import type { CompletionParams, TokenData } from 'llama.rn';
import type { OnDeviceNativeServices } from '../native/services.types';
import {
  DEFAULT_DORY_LOOPS,
  DORY_MODEL_FAMILY,
  localModelDefinition,
  requireLocalModelRuntime,
} from './catalog';
import { generationTokenBudget, LocalContextFull } from './contextWindow';
import type { LocalContextLoader, LocalModelMessage, LocalModelReply } from './engine';
import {
  awaitStartedCompletion,
  checkActiveGeneration,
  completionParams,
  decodeFailed,
  doryLoadOptions,
  doryNeedsReload,
  EMPTY_MODEL_SESSION as EMPTY,
  formatGenerationPrompt,
  loadContextWithFallback,
  localInferenceBackend,
  localModelError,
  localModelPartial,
  LocalModelInterrupted,
  normalizePromptProgress,
  prepareGenerationPrompt,
  readyModelSession,
  requestForegroundUpgrade,
  requestLocalRelocationStop,
  requestNativeStop,
  roundPredictBudget,
  roundThinks,
  type ActiveGeneration as Generation,
  type LoadedModel,
  type LocalGenerationOptions,
  type LocalModelPlacement,
  type LocalModelSessionSnapshot,
  type LocalModelUpdate,
  type PreparedPrompt,
} from './completion';
import {
  modelContextTokens,
  requireContextMemory,
  requireExecutionMemory,
  requireModelMemory,
  type ResidentModel,
} from './memory';
import type { DoryLoopCount, LocalModelDefinition } from './types';
import type { LocalSummaryCheckpoint } from './summary';

export { LocalContextFull, LocalModelInterrupted };
export type {
  LocalGenerationOptions,
  LocalModelPlacement,
  LocalModelSessionSnapshot,
  LocalModelUpdate,
};

/** Context recreations allowed for one completion before its turn fails. */
const DECODE_RECOVERIES = 2;

const ready = ({ definition, contextTokens }: LoadedModel) =>
  readyModelSession(definition.id, contextTokens);

export class LocalModelSession {
  private current: LoadedModel | null = null;
  private loading: Promise<void> | null = null;
  private loadingModelId: string | null = null;
  private loadingDoryNumLoops: DoryLoopCount | undefined;
  private loadingEpoch = 0;
  private loadEpoch = 0;
  private generation: Generation | null = null;
  private failedCheckpoint: string | null = null;
  private unloading = false;
  private disposed = false;
  private placement: LocalModelPlacement = 'foreground';
  private simulator = false;
  private value = EMPTY;

  constructor(
    private readonly native: Pick<
      OnDeviceNativeServices,
      'getMemoryInfo' | 'getDownloadedModelFile'
    >,
    private readonly loadContext: LocalContextLoader,
    private readonly changed: (value: LocalModelSessionSnapshot) => void,
    private readonly doryNumLoops: () => DoryLoopCount = () => DEFAULT_DORY_LOOPS,
  ) {}

  snapshot(): LocalModelSessionSnapshot {
    return this.value;
  }

  /** The resident context that a new load would release first, for switch-aware admission. */
  resident(): ResidentModel | null {
    return this.current
      ? { model: this.current.definition, contextTokens: this.current.contextTokens }
      : null;
  }

  /** A changed Dory setting only replaces an idle resident context; active turns keep theirs. */
  needsReload(id: string): boolean {
    return doryNeedsReload(this.current, id, this.doryNumLoops());
  }

  /**
   * Records whether the app is in the foreground. The next completion recreates the context on
   * the backend that placement allows: GPU work submitted from the background fails natively.
   * Returning to the foreground while a CPU completion is already in flight interrupts it so the
   * active completion moves back to the GPU right away instead of finishing slowly on the CPU.
   */
  setPlacement(placement: LocalModelPlacement): void {
    this.placement = placement;
    requestForegroundUpgrade(
      this.generation,
      this.backend(),
      () => this.setPromptProgress(null),
      (generation) => void this.requestRelocationStop(generation),
    );
  }

  load(id: string): Promise<void> {
    if (this.disposed || this.unloading) {
      return Promise.reject(
        new Error('The on-device model is shutting down. Try again in a moment.'),
      );
    }
    const model = localModelDefinition(id);
    const doryNumLoops = model.family === DORY_MODEL_FAMILY ? this.doryNumLoops() : undefined;
    if (
      this.loading &&
      this.loadingEpoch === this.loadEpoch &&
      this.loadingModelId === id &&
      this.loadingDoryNumLoops === doryNumLoops
    ) {
      return this.loading;
    }
    // The latest request wins. A superseded or cancelled load still owns native memory until it
    // settles, so the new load queues behind it.
    const previous = this.loading;
    const epoch = ++this.loadEpoch;
    this.loadingEpoch = epoch;
    this.loadingModelId = id;
    this.loadingDoryNumLoops = doryNumLoops;
    const promise = (async () => {
      if (previous) {
        await Promise.allSettled([previous]);
      }
      await this.performLoad(model, epoch, doryNumLoops);
    })().finally(() => {
      if (this.loading === promise) {
        this.loading = null;
        this.loadingModelId = null;
        this.loadingDoryNumLoops = undefined;
      }
    });
    this.loading = promise;
    return promise;
  }

  generate(
    messages: LocalModelMessage[],
    tools: object[],
    update: (value: LocalModelUpdate) => void,
    options?: LocalGenerationOptions,
  ): Promise<LocalModelReply> {
    if (this.disposed || this.loading || this.unloading || !this.current || this.generation) {
      return Promise.reject(
        new Error('The on-device model is not ready yet. Wait for it to finish loading.'),
      );
    }
    const generation: Generation = {
      model: this.current,
      relocating: false,
      completing: false,
      relocateRequested: false,
      interrupted: false,
      lateStopRequested: false,
      stopFailure: null,
      promise: null,
    };
    this.generation = generation;
    generation.promise = this.performGeneration(generation, messages, tools, update, options);
    return generation.promise;
  }

  /**
   * Stops local model work promptly. An in-flight load is cancelled without waiting for native
   * initialization; its context is released as soon as the native load returns.
   */
  async stop(): Promise<void> {
    this.cancelLoad();
    await this.stopGeneration();
  }

  async unload(): Promise<void> {
    this.unloading = true;
    this.loadEpoch += 1;
    this.publish({ phase: 'stopping' });
    try {
      if (this.loading) {
        // The load caller receives its error; disposal only waits for safe native ownership.
        await Promise.allSettled([this.loading]);
      }
      await this.stopGeneration();
      await this.releaseCurrent();
      this.publish(EMPTY);
    } catch (error) {
      this.publish({ phase: 'error', error: localModelError(error).message });
      throw error;
    } finally {
      this.unloading = false;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.unload();
  }

  private cancelLoad(): void {
    if (this.loading && this.loadingEpoch === this.loadEpoch) {
      this.loadEpoch += 1;
      this.publish({ phase: 'stopping' });
    }
  }

  private async stopGeneration(): Promise<void> {
    const generation = this.generation;
    if (!generation) {
      return;
    }
    generation.interrupted = true;
    this.publish({ phase: 'stopping' });
    try {
      if (!generation.relocating) {
        await requestNativeStop(generation.model.context);
      }
    } catch (error) {
      generation.stopFailure = localModelError(error);
      this.publish({ phase: 'error', error: generation.stopFailure.message });
      throw error;
    }
    if (generation.promise) {
      try {
        await generation.promise;
      } catch (error) {
        if (!(error instanceof LocalModelInterrupted)) {
          throw error;
        }
      }
    }
  }

  private cancelled(epoch: number): boolean {
    return epoch !== this.loadEpoch || this.disposed;
  }

  private checkLoad(epoch: number): void {
    if (this.cancelled(epoch)) {
      throw new LocalModelInterrupted();
    }
  }

  private async performLoad(
    model: LocalModelDefinition,
    epoch: number,
    doryNumLoops?: DoryLoopCount,
  ): Promise<void> {
    let loaded: LoadedModel | null = null;
    try {
      this.checkLoad(epoch);
      requireLocalModelRuntime(model);
      await this.stopGeneration();
      await this.releaseCurrent();
      this.checkLoad(epoch);
      this.publish({
        phase: 'loading',
        modelId: model.id,
        progress: 0,
        error: null,
        contextTokens: null,
      });
      const file = await this.native.getDownloadedModelFile(model.id);
      if (
        !file ||
        file.id !== model.id ||
        file.sha256 !== model.sha256 ||
        file.bytes !== model.bytes
      ) {
        throw new Error('Download and verify this catalog model before loading it.');
      }
      this.checkLoad(epoch);
      const memory = this.native.getMemoryInfo();
      requireModelMemory(model, memory);
      this.simulator = memory.isSimulator;
      const backend = this.backend();
      const { context, contextTokens } = await loadContextWithFallback(
        this.loadContext,
        model,
        file,
        {
          contextTokens: modelContextTokens(model, memory),
          memory,
          backend,
          ...doryLoadOptions(doryNumLoops),
        },
        () => this.checkLoad(epoch),
        (progress) => !this.cancelled(epoch) && this.publish({ progress }),
      );
      loaded = { definition: model, file, context, contextTokens, backend, failed: false };
      loaded.doryNumLoops = doryNumLoops;
      this.current = loaded;
      this.checkLoad(epoch);
      if (!context.isJinjaSupported()) {
        await this.releaseCurrent();
        throw new Error('This model does not support the verified native tool format.');
      }
      this.publish(ready(loaded));
    } catch (error) {
      if (error instanceof LocalModelInterrupted || this.cancelled(epoch)) {
        if (loaded && this.current === loaded) {
          await this.releaseCurrent();
        }
        if (!this.unloading && !this.disposed) {
          this.publish(this.current ? ready(this.current) : EMPTY);
        }
        throw error instanceof LocalModelInterrupted ? error : new LocalModelInterrupted();
      }
      this.publish({
        phase: 'error',
        modelId: model.id,
        error: localModelError(error).message,
        contextTokens: null,
      });
      throw error;
    }
  }

  private async performGeneration(
    generation: Generation,
    messages: LocalModelMessage[],
    tools: object[],
    update: (value: LocalModelUpdate) => void,
    options?: LocalGenerationOptions,
  ): Promise<LocalModelReply> {
    try {
      requireExecutionMemory(this.native.getMemoryInfo());
      this.publish({ phase: 'running', promptProgress: null, error: null });
      const thinking = roundThinks(generation.model.definition, options?.outputTokens);
      const prompt = await this.preparePrompt(
        generation,
        messages,
        tools,
        thinking,
        options?.checkpoint,
      );
      if (generation.interrupted) {
        throw new LocalModelInterrupted();
      }
      const budget = roundPredictBudget(
        generationTokenBudget(prompt.tokens, generation.model.contextTokens),
        options?.outputTokens,
      );
      let streamed = false;
      return await this.complete(
        generation,
        completionParams(prompt.formatted, budget, thinking, generation.model.definition),
        (value) => {
          if (this.partial(generation, value, update)) {
            streamed = true;
          }
        },
        (percent) => this.promptProgress(generation, percent),
        options?.onStart,
        () => {
          if (streamed) {
            streamed = false;
            update({ content: '', reasoning: '' });
          }
        },
      );
    } finally {
      if (this.generation === generation) {
        this.generation = null;
      }
      // Turn failures leave a healthy resident model ready; only an unknown native stop state is
      // a model error.
      if (
        !generation.stopFailure &&
        !this.loading &&
        !this.unloading &&
        !this.disposed &&
        this.current === generation.model
      ) {
        this.publish({ phase: 'ready' });
      }
    }
  }

  private preparePrompt(
    generation: Generation,
    messages: LocalModelMessage[],
    tools: object[],
    thinking: boolean,
    checkpoint?: LocalSummaryCheckpoint,
  ): Promise<PreparedPrompt> {
    return prepareGenerationPrompt(messages, tools, thinking, generation.model.contextTokens, {
      checkpoint,
      failedCheckpoint: this.failedCheckpoint,
      format: (chat, chatTools, chatThinking) =>
        formatGenerationPrompt(generation, chat, chatTools, chatThinking),
      completeSummary: (prompt, outputTokens) =>
        this.summaryReply(generation, prompt, outputTokens),
      onSummaryFailed: (error, checkpointKey) => {
        checkActiveGeneration(generation);
        if (error instanceof LocalModelInterrupted) {
          throw error;
        }
        requireExecutionMemory(this.native.getMemoryInfo());
        this.failedCheckpoint = checkpointKey;
      },
    });
  }

  private async summaryReply(
    generation: Generation,
    prompt: PreparedPrompt,
    outputTokens: number,
  ): Promise<LocalModelReply> {
    requireExecutionMemory(this.native.getMemoryInfo());
    checkActiveGeneration(generation);
    return this.complete(
      generation,
      completionParams(prompt.formatted, outputTokens, false, generation.model.definition),
    );
  }

  /**
   * Completes the formatted prompt on the backend the app placement allows. A failed native
   * decode, such as Metal refusing background work, recreates the context and evaluates the prompt
   * again, so the reply never carries the partial output of a failed evaluation. Returning to the
   * foreground while a CPU completion is running interrupts it and relocates back to the GPU.
   */
  private async complete(
    generation: Generation,
    params: CompletionParams,
    callback?: (value: TokenData) => void,
    onPromptProgress: (percent: number) => void = () => undefined,
    onStart?: () => void,
    onReset?: () => void,
  ): Promise<LocalModelReply> {
    for (let decodeRecoveries = 0; ;) {
      while (generation.model.failed || generation.model.backend !== this.backend()) {
        await this.relocate(generation);
      }
      generation.relocateRequested = false;
      generation.lateStopRequested = false;
      generation.completing = true;
      let reply: LocalModelReply;
      try {
        const pending = generation.model.context.completion(params, callback, onPromptProgress);
        reply = await awaitStartedCompletion(pending, onStart, generation, () =>
          generation.interrupted
            ? requestNativeStop(generation.model.context)
            : this.requestRelocationStop(generation),
        );
      } finally {
        generation.completing = false;
        if (this.generation === generation) {
          this.setPromptProgress(null);
        }
      }
      const relocateRequested = generation.relocateRequested;
      generation.relocateRequested = false;
      generation.lateStopRequested = false;
      if (generation.stopFailure) {
        throw generation.stopFailure;
      }
      if (generation.interrupted) {
        throw new LocalModelInterrupted();
      }
      if (reply.interrupted) {
        if (relocateRequested) {
          onReset?.();
          continue;
        }
        throw new LocalModelInterrupted();
      }
      if (!decodeFailed(reply)) {
        return reply;
      }
      generation.model.failed = true;
      if (decodeRecoveries === DECODE_RECOVERIES) {
        throw new Error('The local model could not evaluate the prompt. Try again.');
      }
      decodeRecoveries += 1;
      onReset?.();
    }
  }

  private requestRelocationStop(generation: Generation): Promise<void> {
    return requestLocalRelocationStop(generation, (error) => {
      if (this.generation === generation && !this.disposed) {
        this.publish({ phase: 'error', error: error.message });
      }
    });
  }

  /** Recreates the generation's context, with the same window, on the preferred backend. */
  private async relocate(generation: Generation): Promise<void> {
    const previous = generation.model;
    checkActiveGeneration(generation);
    if (this.current !== previous) {
      throw new LocalModelInterrupted();
    }
    this.setPromptProgress(null);
    generation.relocating = true;
    try {
      await this.releaseCurrent();
      checkActiveGeneration(generation);
      const memory = this.native.getMemoryInfo();
      requireContextMemory(previous.definition, previous.contextTokens, memory);
      const backend = this.backend();
      const context = await this.loadContext(
        previous.definition,
        previous.file,
        {
          contextTokens: previous.contextTokens,
          memory,
          backend,
          ...doryLoadOptions(previous.doryNumLoops),
        },
        () => undefined,
      );
      const relocated: LoadedModel = { ...previous, context, backend, failed: false };
      this.current = relocated;
      generation.model = relocated;
      checkActiveGeneration(generation);
    } catch (error) {
      // The released model is gone; settle the session so the next turn loads it again.
      if (!this.current && !this.loading && !this.unloading && !this.disposed) {
        this.publish(
          generation.interrupted
            ? EMPTY
            : { phase: 'error', error: localModelError(error).message, contextTokens: null },
        );
      }
      throw error;
    } finally {
      generation.relocating = false;
    }
  }

  private backend = () => localInferenceBackend(this.simulator, this.placement);

  private setPromptProgress = (next: number | null) =>
    this.value.promptProgress === next ? undefined : this.publish({ promptProgress: next });

  private promptProgress(generation: Generation, value: number): void {
    const active =
      this.generation === generation &&
      !this.disposed &&
      !generation.interrupted &&
      !generation.relocateRequested;
    if (active && Number.isFinite(value)) {
      this.setPromptProgress(normalizePromptProgress(value));
    }
  }

  private partial(
    generation: Generation,
    value: TokenData,
    update: (value: LocalModelUpdate) => void,
  ): boolean {
    return localModelPartial(
      generation,
      value,
      this.generation === generation && !this.disposed,
      () => void this.requestRelocationStop(generation),
      () => this.setPromptProgress(null),
      update,
    );
  }

  private async releaseCurrent(): Promise<void> {
    const current = this.current;
    if (current) {
      await current.context.release();
      if (this.current === current) {
        this.current = null;
      }
    }
  }

  private publish(patch: Partial<LocalModelSessionSnapshot>): void {
    const clearPrompt = patch.phase !== undefined && patch.phase !== 'running';
    this.value = { ...this.value, ...(clearPrompt ? { promptProgress: null } : {}), ...patch };
    this.changed(this.value);
  }
}

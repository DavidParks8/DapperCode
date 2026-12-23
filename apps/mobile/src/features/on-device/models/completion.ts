import type {
  CompletionParams,
  FormattedChatResult,
  JinjaFormattedChatResult,
  TokenData,
} from 'llama.rn';
import { DORY_MODEL_FAMILY } from './catalog';
import { iteratePromptCandidates, LocalContextFull, promptFits } from './contextWindow';
import type {
  LocalContextLoader,
  LocalInferenceBackend,
  LocalModelLoadOptions,
  LocalModelContext,
  LocalModelMessage,
  LocalModelReply,
} from './engine';
import { compactEarlierTurns, type LocalSummaryCheckpoint } from './summary';
import type { DeviceMemory, DoryLoopCount, LocalModelDefinition, LocalModelFile } from './types';

export interface PreparedPrompt {
  formatted: FormattedChatResult | JinjaFormattedChatResult;
  tokens: number;
}

export interface LoadedModel {
  definition: LocalModelDefinition;
  file: LocalModelFile;
  context: LocalModelContext;
  contextTokens: number;
  backend: LocalInferenceBackend;
  doryNumLoops?: DoryLoopCount;
  /** A native decode failed; ggml-metal fails every later decode until the context is recreated. */
  failed: boolean;
}

export interface ActiveGeneration {
  /** Replaced when the context is recreated on another backend mid-generation. */
  model: LoadedModel;
  /** The context is being recreated, so there is no native completion to stop. */
  relocating: boolean;
  /** A native `completion()` call is in flight on `model.context`. */
  completing: boolean;
  /** Returning to the foreground asked to stop an in-flight CPU completion and move to GPU. */
  relocateRequested: boolean;
  interrupted: boolean;
  lateStopRequested: boolean;
  stopFailure: Error | null;
  promise: Promise<LocalModelReply> | null;
}

export function checkActiveGeneration(generation: ActiveGeneration): void {
  if (generation.interrupted) {
    throw new LocalModelInterrupted();
  }
  if (generation.stopFailure) {
    throw generation.stopFailure;
  }
}

export async function formatGenerationPrompt(
  generation: ActiveGeneration,
  messages: LocalModelMessage[],
  tools: object[],
  thinking: boolean,
): Promise<PreparedPrompt> {
  checkActiveGeneration(generation);
  const formatted = await generation.model.context.getFormattedChat(messages, null, {
    tools,
    tool_choice: tools.length ? 'auto' : 'none',
    enable_thinking: thinking,
    reasoning_format: 'auto',
  });
  const tokens = (await generation.model.context.tokenize(formatted.prompt)).tokens.length;
  checkActiveGeneration(generation);
  return { formatted, tokens };
}

/** Native llamaStopCompletion returns undefined instead of a Promise; normalize here. */
export function requestNativeStop(
  context: Pick<LocalModelContext, 'stopCompletion'>,
): Promise<void> {
  return Promise.resolve().then(() => context.stopCompletion());
}

export interface LocalModelSessionSnapshot {
  phase: 'empty' | 'loading' | 'ready' | 'running' | 'stopping' | 'error';
  modelId: string | null;
  progress: number;
  /** 0–99 while prompt processing is running, otherwise null. */
  promptProgress: number | null;
  /** A model-level failure (load or native stop). Turn failures belong to the conversation. */
  error: string | null;
  /** The context size of the resident model, chosen from fresh memory headroom at load. */
  contextTokens: number | null;
}

export interface LocalModelUpdate {
  content: string;
  reasoning: string;
}

export interface LocalGenerationOptions {
  checkpoint?: LocalSummaryCheckpoint;
  outputTokens?: number;
  /** Called synchronously right after native `completion()` is invoked (after initial PP progress). */
  onStart?: () => void;
}

/** Where the app is running; iOS refuses GPU work from background apps. */
export type LocalModelPlacement = 'foreground' | 'background';

export function doryLoadOptions(
  doryNumLoops?: DoryLoopCount,
): Pick<LocalModelLoadOptions, 'doryNumLoops'> {
  return doryNumLoops === undefined ? {} : { doryNumLoops };
}

export function doryNeedsReload(
  current: LoadedModel | null,
  id: string,
  loops: DoryLoopCount,
): boolean {
  return (
    current?.definition.id === id &&
    current.doryNumLoops !== undefined &&
    current.doryNumLoops !== loops
  );
}

export function localInferenceBackend(
  simulator: boolean,
  placement: LocalModelPlacement,
): LocalInferenceBackend {
  return simulator || placement === 'background' ? 'cpu' : 'gpu';
}

export function localModelError(error: unknown): Error {
  return error instanceof Error ? error : new Error('The native model operation failed.');
}

export function requestForegroundUpgrade(
  generation: ActiveGeneration | null,
  backend: LocalInferenceBackend,
  clear: () => void,
  stop: (generation: ActiveGeneration) => void,
): void {
  if (
    !generation ||
    generation.interrupted ||
    generation.relocating ||
    !generation.completing ||
    generation.relocateRequested ||
    generation.model.backend !== 'cpu' ||
    backend !== 'gpu'
  ) {
    return;
  }
  generation.relocateRequested = true;
  clear();
  stop(generation);
}

export function requestLocalRelocationStop(
  generation: ActiveGeneration,
  failed: (error: Error) => void,
): Promise<void> {
  return requestNativeStop(generation.model.context).catch((error: unknown) => {
    generation.stopFailure = localModelError(error);
    failed(generation.stopFailure);
  });
}

export function localModelPartial(
  generation: ActiveGeneration,
  value: TokenData,
  active: boolean,
  stop: () => void,
  progress: () => void,
  update: (value: LocalModelUpdate) => void,
): boolean {
  if (!active) {
    return false;
  }
  if (generation.interrupted || generation.relocateRequested) {
    if (!generation.lateStopRequested) {
      generation.lateStopRequested = true;
      stop();
    }
    return false;
  }
  progress();
  if (value.accumulated_text !== undefined) {
    update({ content: value.content ?? '', reasoning: value.reasoning_content ?? '' });
    return true;
  }
  return false;
}

export const EMPTY_MODEL_SESSION: LocalModelSessionSnapshot = {
  phase: 'empty',
  modelId: null,
  progress: 0,
  promptProgress: null,
  error: null,
  contextTokens: null,
};

export function readyModelSession(
  modelId: string,
  contextTokens: number,
): LocalModelSessionSnapshot {
  return {
    phase: 'ready',
    modelId,
    progress: 100,
    promptProgress: null,
    error: null,
    contextTokens,
  };
}

export class LocalModelInterrupted extends Error {
  constructor() {
    super('Local model work was interrupted.');
    this.name = 'LocalModelInterrupted';
  }
}

/** Capped rounds (child agents) cannot spare output tokens for reasoning. */
export function roundThinks(model: LocalModelDefinition, outputTokens?: number): boolean {
  return model.thinking === true && outputTokens === undefined;
}

/** Clamps a prompt-processing percentage into 0–99, or null once prompt processing finishes. */
export function normalizePromptProgress(value: number): number | null {
  return value >= 100 ? null : Math.max(0, Math.min(99, Math.floor(value)));
}

export function roundPredictBudget(
  availableBudget: number,
  outputTokens: number | undefined,
): number {
  return Math.min(
    availableBudget,
    outputTokens === undefined ? Infinity : Math.max(1, Math.min(512, outputTokens)),
  );
}

/**
 * Runs `onStart` after launching native completion, reissuing `stopCompletion` if the generation
 * was interrupted or asked to relocate synchronously during launch (before native `rewind()`) or
 * if `onStart` throws.
 */
export async function awaitStartedCompletion(
  pending: Promise<LocalModelReply>,
  onStart: (() => void) | undefined,
  generation: { interrupted: boolean; relocateRequested?: boolean },
  stopCompletion: () => Promise<void>,
): Promise<LocalModelReply> {
  const stop = () => Promise.resolve().then(stopCompletion);
  const abort = () => {
    generation.interrupted = true;
    return stop();
  };
  if (!generation.interrupted && !generation.relocateRequested) {
    try {
      onStart?.();
    } catch (error) {
      await Promise.allSettled([abort(), pending]);
      throw error;
    }
  }
  if (generation.interrupted) {
    await Promise.allSettled([abort(), pending]);
  } else if (generation.relocateRequested) {
    await Promise.allSettled([stop(), pending]);
  }
  return pending;
}

/**
 * llama.rn ends a completion without any stop reason when a native decode fails, for example when
 * iOS refuses GPU work from a background app. Metal then fails every later decode until the
 * context is recreated.
 */
export function decodeFailed(reply: LocalModelReply): boolean {
  return (
    !reply.interrupted &&
    !reply.stopped_eos &&
    !reply.stopped_word &&
    !reply.stopped_limit &&
    !reply.context_full
  );
}

// Fields of llama.rn's Jinja formatting result that its own messages path forwards to completion.
const FORMATTED_COMPLETION_KEYS = [
  'chat_format',
  'grammar',
  'grammar_lazy',
  'grammar_triggers',
  'preserved_tokens',
  'generation_prompt',
  'thinking_forced_open',
  'thinking_start_tag',
  'thinking_end_tag',
  'chat_parser',
] as const;

/** Mirrors llama.rn's own messages-to-prompt mapping so completion reuses one formatted prompt. */
export function completionParams(
  formatted: FormattedChatResult | JinjaFormattedChatResult,
  nPredict: number,
  thinking = false,
  model?: LocalModelDefinition,
): CompletionParams {
  const jinja: JinjaFormattedChatResult =
    formatted.type === 'jinja'
      ? formatted
      : {
          type: formatted.type,
          prompt: formatted.prompt,
          has_media: formatted.has_media,
        };
  const forwarded: Partial<CompletionParams> = Object.fromEntries(
    FORMATTED_COMPLETION_KEYS.flatMap((key) => {
      const value = jinja[key];
      return value === undefined || value === null || value === '' ? [] : [[key, value]];
    }),
  );
  return {
    ...forwarded,
    ...(jinja.additional_stops ? { stop: [...jinja.additional_stops] } : {}),
    prompt: formatted.prompt,
    enable_thinking: thinking,
    reasoning_format: 'auto',
    temperature: model?.family === DORY_MODEL_FAMILY ? 1 : 0.2,
    ...(model?.family === DORY_MODEL_FAMILY ? { top_p: 0.95 } : {}),
    n_predict: nPredict,
  };
}

/**
 * Formats with the real chat template and tokenizer, compacting earlier context only when the
 * prompt would not leave room to generate. The chosen formatted prompt is passed straight to
 * completion so the template is rendered once per attempt. Stored history is never modified.
 */
export async function prepareGenerationPrompt(
  messages: LocalModelMessage[],
  tools: object[],
  thinking: boolean,
  contextTokens: number,
  options: {
    checkpoint?: LocalSummaryCheckpoint;
    failedCheckpoint: string | null;
    format: (
      chat: LocalModelMessage[],
      tools: object[],
      thinking: boolean,
    ) => Promise<PreparedPrompt>;
    completeSummary: (prompt: PreparedPrompt, outputTokens: number) => Promise<LocalModelReply>;
    onSummaryFailed: (error: unknown, checkpointKey: string) => void;
  },
): Promise<PreparedPrompt> {
  const original = await options.format(messages, tools, thinking);
  // Two free generation reserves always leave room for the next tool round. A summary that
  // failed for this earlier history is not retried; elision runs instead.
  if (
    options.checkpoint &&
    options.checkpoint.key !== options.failedCheckpoint &&
    !promptFits(original.tokens, contextTokens, 2)
  ) {
    const checkpoint = options.checkpoint;
    const compacted = await compactEarlierTurns(messages, original, contextTokens, checkpoint, {
      format: (chat, withTools) =>
        // Summary prompts (no tools) never think; their output cap holds only memory.
        options.format(chat, withTools ? tools : [], withTools && thinking),
      complete: (prompt, outputTokens) => options.completeSummary(prompt, outputTokens),
      failed: (error) => options.onSummaryFailed(error, checkpoint.key),
    });
    if (compacted) {
      return compacted;
    }
  }
  let fallback: PreparedPrompt | null = null;
  // A history candidate that fits is preferred to eliding the current turn's own output.
  for (const candidate of iteratePromptCandidates(messages, () => fallback !== null)) {
    const prepared =
      candidate.scope === 'original'
        ? original
        : await options.format(candidate.messages, tools, thinking);
    if (!promptFits(prepared.tokens, contextTokens)) {
      continue;
    }
    // Once compaction is needed, free extra room so the next rounds keep a stable prefix.
    if (candidate.scope !== 'history' || promptFits(prepared.tokens, contextTokens, 2)) {
      return prepared;
    }
    fallback ??= prepared;
  }
  if (fallback) {
    return fallback;
  }
  throw new LocalContextFull();
}

/** Native llama.rn/llama.cpp load failures that can recover by stepping down the context window. */
const NATIVE_CONTEXT_ALLOCATION_FAILURE = /failed to load model|failed to allocate/i;

/**
 * Loads a native context, stepping the window down by half toward `model.contextTokens` if a
 * large-context allocation fails (for example exceeding Metal's single-buffer limit).
 */
export async function loadContextWithFallback(
  loadContext: LocalContextLoader,
  model: LocalModelDefinition,
  file: LocalModelFile,
  options: {
    contextTokens: number;
    memory: DeviceMemory;
    backend: LocalInferenceBackend;
    doryNumLoops?: DoryLoopCount;
  },
  check: () => void,
  onProgress: (percent: number) => void,
): Promise<{ context: LocalModelContext; contextTokens: number }> {
  let contextTokens = options.contextTokens;
  for (;;) {
    try {
      const context = await loadContext(model, file, { ...options, contextTokens }, onProgress);
      return { context, contextTokens };
    } catch (error) {
      check();
      const message = error instanceof Error ? error.message : '';
      if (
        error instanceof LocalModelInterrupted ||
        contextTokens <= model.contextTokens ||
        !NATIVE_CONTEXT_ALLOCATION_FAILURE.test(message)
      ) {
        throw error;
      }
      contextTokens = Math.max(model.contextTokens, Math.floor(contextTokens / 2));
      onProgress(0);
    }
  }
}

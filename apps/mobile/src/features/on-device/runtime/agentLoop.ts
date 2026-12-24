import { randomUUID } from 'expo-crypto';
import type { ApprovalPolicy, ChatToolKind } from '@bridge/types/types';
import { LocalModelInterrupted } from '../models/session';
import type { LocalModelSession } from '../models/session';
import { retryableLocalMessages } from './modelHistory';
import type {
  LocalMessage,
  LocalThread,
  LocalToolCall,
  LocalAgentRun as Run,
  LocalRunSnapshot,
  LocalToolExecutor,
  LocalToolApprovalPolicy,
} from './types';
import { advertisedLocalTools, localToolAdvertised, toolDefinitionName } from './toolDefinition';
import { localAgentSystemPrompt } from './systemPrompt';
import type { LocalWorkspaceGuidance } from './workspaceGuidance';
import { awaitLocalApproval, performLocalTool } from './toolRunner';
import * as skillTool from './skillTool';
import type { LocalSkillRun } from './skillTool';
import { LocalInferenceScheduler } from './inferenceScheduler';
import {
  CHILD_OUTPUT_TOKENS,
  CHILD_ROUNDS,
  childAllowsTool,
  localRunSnapshot,
  delegateLocalChildren,
  delegationRequests,
  readChild,
  type LocalDelegationRequest,
  type LocalThreadPort,
} from './delegation';
import { IDLE_LOCAL_RUN as IDLE } from './types';
import {
  clearLocalInterruptionNotice,
  createLocalAgentRun,
  enqueueLocalSteer,
  ensureLocalRunModelReady,
  localConversationTitle,
  localSteerBindings,
  interruptLocalRun,
  type LocalThreadSettlement,
  runLocalRounds,
  settleLocalRunFailure,
  settledLocalThread,
} from './agentPolicy';

export { retryableLocalMessages } from './modelHistory';
export {
  LOCAL_STOPPED_DEFAULT_MESSAGE,
  localConversationTitle,
  REPEATED_TOOL_CALL_LIMIT,
  repeatedToolCallError,
} from './agentPolicy';
export type {
  LocalRunSnapshot,
  LocalToolApproval,
  LocalToolExecutor,
  LocalToolApprovalPolicy,
} from './types';
import { executeWithToolOutput } from './toolArtifacts';
import { localConversationContext } from './contextMemory';
type ModelPort = Pick<LocalModelSession, 'snapshot' | 'load' | 'generate' | 'stop'> &
  Partial<Pick<LocalModelSession, 'needsReload'>>;

import {
  executeInteractionTool,
  isInteractionTool,
  resolveLocalInput,
  localTaskPrompt,
  type LocalInputReply,
} from './interactionTools';
export class LocalAgentLoop {
  private active: Run | null = null;
  private value: LocalRunSnapshot = IDLE;
  private approvalPolicy: ApprovalPolicy = 'untrusted';
  private readonly scheduler: LocalInferenceScheduler;
  private readonly children = new Set<LocalAgentLoop>();
  private readonly skills: skillTool.LocalSkillBinding;

  constructor(
    private readonly threads: LocalThreadPort,
    private readonly model: ModelPort,
    private readonly definitions: object[],
    private readonly execute: LocalToolExecutor,
    private readonly changed: (value: LocalRunSnapshot) => void,
    private readonly approval: LocalToolApprovalPolicy,
    private readonly today: () => Date = () => new Date(),
    private readonly guidance?: LocalWorkspaceGuidance,
    private readonly childAgent?: 'explore' | 'general',
    scheduler?: LocalInferenceScheduler,
  ) {
    this.scheduler = scheduler ?? new LocalInferenceScheduler(model);
    this.skills = new skillTool.LocalSkillBinding(guidance?.skills, childAgent ?? 'build');
  }

  snapshot(): LocalRunSnapshot {
    return this.value;
  }

  setApprovalPolicy(policy: ApprovalPolicy): void {
    this.approvalPolicy = policy;
    for (const child of this.children) {
      child.setApprovalPolicy(policy);
    }
    const pending = this.value.approval;
    if (!this.active?.stopped && pending && this.automaticallyApproves(pending.kind)) {
      this.active?.approval?.resolve('policy');
    }
  }

  private automaticallyApproves(kind: ChatToolKind): boolean {
    return (
      this.approvalPolicy === 'never' ||
      (this.approvalPolicy === 'on-request' && ['read', 'search', 'think'].includes(kind))
    );
  }

  /**
   * Starts a turn. The model is loaded before the message is recorded, so `accepted` (which should
   * clear the composer draft) runs only once the turn has truly started.
   */
  send(
    id: string,
    input: string,
    submissionId: string,
    accepted?: () => void,
    skills?: LocalSkillRun,
  ): Promise<LocalThread> {
    const thread = this.threads.get(id);
    const active = this.active;
    if (active?.threadId === id && active.submissionId === submissionId && active.promise) {
      return active.promise;
    }
    if (
      thread.messages.some(
        (message) => message.role === 'user' && message.id === `user-${submissionId}`,
      )
    ) {
      return Promise.resolve(thread);
    }
    if (active) {
      return Promise.reject(
        new Error('Stop the active local conversation before starting another run.'),
      );
    }
    if (!input.trim() || input.length > 100_000 || !submissionId) {
      return Promise.reject(new Error('Enter a message of at most 100000 characters.'));
    }
    const run = this.createRun(thread, submissionId, skills);
    run.promise = this.perform(run, async () => {
      const now = new Date().toISOString();
      this.threads.change(run.threadId, (current) => ({
        ...current,
        status: 'running',
        activeTurnId: run.turnId,
        lastSubmissionId: submissionId,
        lastError: null,
        ...clearLocalInterruptionNotice(current),
        updatedAt: now,
        title: current.messages.length === 0 ? localConversationTitle(input) : current.title,
        messages: [
          ...current.messages,
          { id: `user-${submissionId}`, role: 'user', content: input, createdAt: now },
        ],
      }));
      await this.threads.save(run.threadId);
      accepted?.();
      if (!this.childAgent) {
        await this.skills.activate(this.threads, run, input, (call) => this.tool(run, call, false));
      }
    });
    return run.promise;
  }

  /** Resends or continues the last failed or interrupted user turn without replaying any tool. */
  retry(id: string): Promise<LocalThread> {
    if (this.active) {
      return Promise.reject(
        new Error('Stop the active local conversation before retrying another turn.'),
      );
    }
    const thread = this.threads.get(id);
    if (!retryableLocalMessages(thread)) {
      return Promise.reject(new Error('This conversation has no failed or stopped turn to retry.'));
    }
    const run = this.createRun(thread, null, skillTool.userActivatedSkills(thread));
    run.promise = this.perform(run, async () => {
      this.threads.change(run.threadId, (current) => ({
        ...current,
        status: 'running',
        activeTurnId: run.turnId,
        lastError: null,
        ...clearLocalInterruptionNotice(current),
        updatedAt: new Date().toISOString(),
        messages: retryableLocalMessages(current) ?? current.messages,
      }));
      await this.threads.save(run.threadId);
    });
    return run.promise;
  }

  /** Approves or declines the pending tool call identified by `callId`. */
  resolveApproval(callId: string, approved: boolean): void {
    for (const child of this.children) {
      if (child.snapshot().approval?.callId === callId) {
        child.resolveApproval(callId, approved);
        return;
      }
    }
    const run = this.active;
    const pending = run?.approval;
    if (!run || !pending || pending.callId !== callId) {
      throw new Error('This approval request is no longer pending.');
    }
    if (!run.stopped) {
      this.publish(run, approved ? 'tool' : 'preparing', approved ? this.value.toolName : null);
    }
    pending.resolve(approved);
  }

  resolveUserInput(requestId: string, reply: LocalInputReply): void {
    for (const child of this.children) {
      if (child.snapshot().userInput?.requestId === requestId) {
        child.resolveUserInput(requestId, reply);
        return;
      }
    }
    const run = this.active;
    resolveLocalInput(run, requestId, reply, () => {
      if (run) {
        this.publish(run, 'tool', 'ask_user');
      }
    });
  }

  /** Steers the active run on `id` with a new user message; resolves false if the run settled first. */
  steer(id: string, input: string, submissionId: string): Promise<boolean> {
    const args = [this.threads, this.active, Boolean(this.childAgent)] as const;
    return enqueueLocalSteer(...args, () => this.model.stop(), id, input, submissionId);
  }

  /** Stops the active run; `reason` replaces the default interruption message. */
  async stop(reason?: string): Promise<void> {
    const run = this.active;
    if (!run) {
      return;
    }
    if (!run.stopped) {
      run.stopReason = reason;
    }
    run.stopped = true;
    run.steerInterrupt = false;
    if (this.value.phase !== 'persisting') {
      this.publish(run, 'stopping');
    }
    run.controller.abort();
    run.signalStop();
    const children = [...this.children].map((child) => child.stop(run.stopReason));
    if (!this.childAgent) {
      await this.model.stop();
    }
    await Promise.allSettled(children);
    if (run.promise) {
      await Promise.allSettled([run.promise]);
    }
  }

  private createRun(thread: LocalThread, submissionId: string | null, skills?: LocalSkillRun): Run {
    return (this.active = createLocalAgentRun(thread, submissionId, skills));
  }

  private async perform(run: Run, begin: () => Promise<void>): Promise<LocalThread> {
    let started = false;
    try {
      this.publish(run, 'preparing');
      await ensureLocalRunModelReady(this.model, run, Boolean(this.childAgent));
      this.checkStopped(run);
      started = true;
      await begin();
      run.started = true;
      this.checkStopped(run);
      await this.rounds(run);
      return await this.settle(run, { status: 'complete', error: null });
    } catch (error) {
      return await settleLocalRunFailure(this.threads, run, started, error, (outcome) =>
        this.settle(run, outcome),
      );
    } finally {
      for (const steer of run.pendingSteers.splice(0)) {
        steer.resolve(false);
      }
      if (this.active === run) {
        this.active = null;
        this.value = IDLE;
        this.changed(this.value);
      }
    }
  }

  private async rounds(run: Run): Promise<void> {
    return runLocalRounds(this.threads, run, this.childAgent ? CHILD_ROUNDS : 32, {
      check: () => this.checkStopped(run),
      tool: (call, repeated) => this.tool(run, call, repeated),
      approval: this.skills.policy(this.approval, run),
      steer: localSteerBindings(
        this.threads,
        run,
        () => this.checkStopped(run),
        this.childAgent
          ? undefined
          : (text) =>
              this.skills.activate(this.threads, run, text, (call) => this.tool(run, call, false)),
      ),
      generate: async (assistantId) => {
        run.generating = true;
        try {
          this.checkStopped(run, false);
          if (this.value.phase !== 'preparing') {
            this.publish(run, 'preparing');
          }
          await ensureLocalRunModelReady(this.model, run, Boolean(this.childAgent));
          this.checkStopped(run, false);
          const contextTokens = this.contextTokens();
          const web = localToolAdvertised('web_search', contextTokens);
          const context = await interruptLocalRun(run, this.modelContext(run, assistantId, web));
          this.checkStopped(run, false);
          const tools = advertisedLocalTools(
            this.skills.tools(this.definitions, run.workspaceId),
            contextTokens,
          );
          let announced = false;
          const enterGenerating = () => {
            this.checkStopped(run, false);
            if (!announced) {
              announced = true;
              this.publish(run, 'generating');
            }
          };
          const reply = await this.scheduler.generate(
            run.controller.signal,
            () => run.stopped || run.steerInterrupt || this.active !== run,
            context.messages,
            tools,
            ({ content, reasoning }) => {
              if (this.active === run && !run.stopped && !run.steerInterrupt) {
                this.message(run.threadId, assistantId, (m) => ({ ...m, content, reasoning }));
              }
            },
            {
              ...context.options,
              ...(this.childAgent ? { outputTokens: CHILD_OUTPUT_TOKENS } : {}),
              onStart: enterGenerating,
            },
          );
          if (!run.stopped && !run.steerInterrupt) {
            enterGenerating();
          }
          return reply;
        } finally {
          run.generating = false;
        }
      },
    });
  }

  private async tool(run: Run, call: LocalToolCall, repeated: boolean): Promise<void> {
    run.activeTools += 1;
    try {
      await performLocalTool(this.threads, run, call, repeated, {
        permission: this.skills.approval(this.approval, run, call.id),
        allows: (kind, name) =>
          this.automaticallyApproves(kind) || run.skills.preApproved.has(name),
        approve: (id, permission) =>
          awaitLocalApproval(this.threads, run, call, id, permission, {
            automatic: () => this.automaticallyApproves(permission.kind),
            publish: (approval) => this.publish(run, 'approval', call.function.name, approval),
            check: () => this.checkStopped(run),
          }),
        validate: (name) => {
          if (this.childAgent && !childAllowsTool(this.childAgent, name)) {
            throw new Error('Not run: this child is read-only or requested recursive delegation.');
          }
        },
        execute: (name, args, id) => this.executeTool(run, name, args, id, call.id),
        started: () => this.publish(run, 'tool', call.function.name),
        check: () => this.checkStopped(run),
        outputLimit: this.childAgent ? 8192 : undefined,
      });
    } finally {
      run.activeTools = Math.max(0, run.activeTools - 1);
      if (run.activeTools === 0 && this.active === run && !run.stopped) {
        this.publish(run, 'preparing');
      }
    }
  }

  private async executeTool(
    run: Run,
    name: string,
    args: unknown,
    id: string,
    callId: string,
  ): Promise<unknown> {
    // The user's /name runs before any model round, so there are no reviewed rules to fence.
    if (this.guidance && !skillTool.isUserSkillCall(callId)) {
      await interruptLocalRun(
        run,
        this.guidance.beforeTool(run.workspaceId, run.guidance, name, args, run.controller.signal),
      );
      this.checkStopped(run);
    }
    const fork = this.childAgent
      ? null
      : (prompt: string, seed: LocalSkillRun) =>
          this.delegate(run, id, [{ agent: 'general', prompt }], seed);
    const dispatch: LocalToolExecutor = async (workspace, tool, input, signal, offload) => {
      if (isInteractionTool(tool)) {
        return executeInteractionTool(
          this.threads,
          run,
          {
            id: callId,
            type: 'function',
            function: { name: tool, arguments: JSON.stringify(input) },
          },
          input,
          () => this.publish(run, 'input', tool),
        );
      }
      if (tool === 'read_child') {
        return readChild(
          {
            ...this.threads.get(run.threadId),
            workspaceId: run.workspaceId,
            modelId: run.modelId,
          },
          input,
        );
      }
      if (tool === 'task' || (tool === 'skill' && this.guidance)) {
        const result = await (tool === 'skill'
          ? this.skills.execute(run, input, callId, this.definitions.map(toolDefinitionName), fork)
          : this.delegate(run, id, delegationRequests(input)));
        this.checkStopped(run);
        return result;
      }
      return this.execute(workspace, tool, input, signal, offload);
    };
    const result: unknown = JSON.parse(
      await executeWithToolOutput(
        this.threads.artifacts,
        { ...this.threads.get(run.threadId), workspaceId: run.workspaceId },
        name,
        args,
        run.controller.signal,
        dispatch,
      ),
    );
    return result;
  }

  private contextTokens(): number {
    return this.model.snapshot().contextTokens ?? 8192;
  }

  private async modelContext(
    run: Run,
    pendingAssistantId: string,
    web: boolean,
  ): Promise<ReturnType<typeof localConversationContext>> {
    const guidance = await this.guidance?.prompt(
      run.workspaceId,
      run.guidance,
      this.contextTokens(),
      run.controller.signal,
      this.skills.agent,
    );
    this.checkStopped(run);
    const today = this.today();
    const tasks = this.threads.get(run.threadId).tasks ?? [];
    const context = (guidance?.content ?? '') + localTaskPrompt(tasks, this.contextTokens());
    return localConversationContext(
      this.threads,
      run.threadId,
      pendingAssistantId,
      (memory) =>
        localAgentSystemPrompt(run.modelId, today, this.childAgent, context + memory, web),
      () => this.checkStopped(run),
      (phase) => this.publish(run, phase === 'compacting' ? 'compacting' : 'preparing'),
    );
  }

  private message(
    id: string,
    messageId: string,
    update: (message: LocalMessage) => LocalMessage,
  ): void {
    this.threads.change(id, (thread) => ({
      ...thread,
      updatedAt: new Date().toISOString(),
      messages: thread.messages.map((message) =>
        message.id === messageId ? update(message) : message,
      ),
    }));
  }

  private async settle(run: Run, outcome: LocalThreadSettlement): Promise<LocalThread> {
    this.publish(run, 'persisting');
    const now = new Date().toISOString();
    const thread = this.threads.change(run.threadId, (current) =>
      settledLocalThread(current, outcome, now),
    );
    await this.threads.save(run.threadId);
    return thread;
  }

  private checkStopped(run: Run, allowSteer = true): void {
    if (run.stopped || (!allowSteer && run.steerInterrupt) || this.active !== run) {
      throw new LocalModelInterrupted();
    }
  }

  private publish(
    run: Run,
    phase: LocalRunSnapshot['phase'],
    toolName: string | null = null,
    approval: LocalRunSnapshot['approval'] = null,
  ): void {
    this.value = localRunSnapshot(
      run,
      phase,
      toolName,
      approval,
      this.value,
      [...this.children].map((child) => child.snapshot()),
    );
    this.changed(this.value);
  }

  private delegate(
    run: Run,
    messageId: string,
    requests: LocalDelegationRequest[],
    skills?: LocalSkillRun,
  ): Promise<{ children: object[] }> {
    return delegateLocalChildren(
      this.threads,
      run,
      messageId,
      requests,
      async (child, prompt, port) => {
        const definitions = this.definitions.filter((definition) =>
          childAllowsTool(child.agent, toolDefinitionName(definition)),
        );
        const loop = new LocalAgentLoop(
          port,
          this.model,
          definitions,
          this.execute,
          () => {
            if (this.active === run) {
              this.publish(run, run.stopped ? 'stopping' : 'tool', 'task');
            }
          },
          this.approval,
          this.today,
          this.guidance,
          child.agent,
          this.scheduler,
        );
        loop.setApprovalPolicy(this.approvalPolicy);
        this.children.add(loop);
        try {
          return await loop.send(child.id, prompt, randomUUID(), undefined, skills);
        } finally {
          this.children.delete(loop);
        }
      },
    );
  }
}

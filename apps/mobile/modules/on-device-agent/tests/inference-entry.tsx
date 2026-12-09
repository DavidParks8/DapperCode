/* eslint-disable max-lines -- native simulator test entry bundles all gate checks in one root file */
import { registerRootComponent } from 'expo';
import { randomUUID } from 'expo-crypto';
import { File, Paths } from 'expo-file-system';
import { initLlama, type LlamaContext } from 'llama.rn';
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';

import { isRecord } from '@shared/records';
import { getOnDeviceNativeServices } from '../../../src/features/on-device/native/services';
import { isOnDeviceNativeError } from '../../../src/features/on-device/native/services.errors';
import type { OnDeviceNativeServices } from '../../../src/features/on-device/native/services.types';
import {
  LOCAL_TOOL_DEFINITIONS,
  localToolExecutor,
} from '../../../src/features/on-device/runtime/localTools';
import type { LocalToolExecutor } from '../../../src/features/on-device/runtime/agentLoop';
import { localAgentSystemPrompt } from '../../../src/features/on-device/runtime/systemPrompt';
import { localModelHistory } from '../../../src/features/on-device/runtime/modelHistory';
import { LocalSkills } from '../../../src/features/on-device/runtime/skills';
import { executeLocalSkill } from '../../../src/features/on-device/runtime/skillTool';
import { LocalToolInputError } from '../../../src/features/on-device/runtime/toolArguments';
import {
  executeWithToolOutput,
  LocalToolArtifacts,
  TOOL_OUTPUT_INLINE_CHARACTERS,
} from '../../../src/features/on-device/runtime/toolArtifacts';
import {
  advertisedLocalTools,
  localToolAdvertised,
  toolDefinitionName,
} from '../../../src/features/on-device/runtime/toolDefinition';
import type { LocalMessage } from '../../../src/features/on-device/runtime/types';
import { LocalWorkspaceGuidance } from '../../../src/features/on-device/runtime/workspaceGuidance';
import { executeFileTool } from '../../../src/features/on-device/workspaces/fileTools';
import { localModelDefinition } from '../../../src/features/on-device/models/catalog';
import {
  outputReserveTokens,
  promptFits,
} from '../../../src/features/on-device/models/contextWindow';
import {
  modelContextTokens,
  requireModelMemory,
} from '../../../src/features/on-device/models/memory';
import { completionParams } from '../../../src/features/on-device/models/completion';
import { rollingSummary, summaryCharacters } from '../../../src/features/on-device/models/summary';
import { STOPPED_BEFORE_APPROVAL } from '../../../src/features/on-device/runtime/toolRunner';
import type {
  LocalModelDefinition,
  LocalModelFile,
} from '../../../src/features/on-device/models/types';
import {
  nativeContextParams,
  type LocalModelMessage,
  type LocalModelReply,
} from '../../../src/features/on-device/models/engine';

const checks: Record<string, boolean> = {};
const metrics: Record<string, number> = {};
const outcome = new File(Paths.document, 'native-inference-result.json');

function check(condition: unknown, name: string, detail = ''): asserts condition {
  if (!condition) {
    throw new Error(`${name}${detail ? `: ${detail}` : ''}`);
  }
  checks[name] = true;
  outcome.writeSync(JSON.stringify({ status: 'running', checks }));
}

async function withModel(
  model: LocalModelDefinition,
  file: LocalModelFile,
  run: (context: LlamaContext, contextTokens: number) => Promise<void>,
) {
  const memory = getOnDeviceNativeServices().getMemoryInfo();
  requireModelMemory(model, memory);
  check(true, 'nativeMemoryAdmission');
  // The production foreground context parameters: admitted context size, threads, batch, one
  // sequence, and prompt-state reuse.
  const contextTokens = modelContextTokens(model, memory);
  const context = await initLlama(
    nativeContextParams(model, file, { contextTokens, memory, backend: 'gpu' }),
  );
  try {
    await run(context, contextTokens);
  } finally {
    await context.release();
  }
}

/** Production reasoning setting, plus output room so a gate budget never truncates reasoning. */
function thinking(modelId: string) {
  const on = localModelDefinition(modelId).thinking === true;
  return { enable_thinking: on, extraTokens: on ? 1024 : 0 };
}

/** The tools and system prompt a production round advertises at this context size. */
function productionPrefix(modelId: string, contextTokens: number) {
  return {
    tools: advertisedLocalTools(LOCAL_TOOL_DEFINITIONS, contextTokens),
    system: localAgentSystemPrompt(
      modelId,
      new Date(),
      undefined,
      '',
      localToolAdvertised('web_search', contextTokens),
    ),
  };
}

/** Real-tokenizer prompt sizes for every context tier, independent of the loaded context. */
async function measureToolTiers(modelId: string, context: LlamaContext) {
  const user = { role: 'user', content: 'Read hello.txt.' };
  const measure = async (system: string, tools: object[]) => {
    const formatted = await context.getFormattedChat(
      [{ role: 'system', content: system }, user],
      null,
      {
        tools,
        tool_choice: 'auto',
        enable_thinking: thinking(modelId).enable_thinking,
        reasoning_format: 'auto',
      },
    );
    return (await context.tokenize(formatted.prompt)).tokens.length;
  };
  metrics['allToolsPromptTokens'] = await measure(
    localAgentSystemPrompt(modelId, new Date()),
    LOCAL_TOOL_DEFINITIONS,
  );
  for (const tier of [4096, 8192, 16_384]) {
    const { system, tools } = productionPrefix(modelId, tier);
    metrics[`toolCount${tier}`] = tools.length;
    metrics[`promptTokens${tier}`] = await measure(system, tools);
  }
  // A default 3 KiB file read must still fit beside the smallest context's fixed prompt.
  check(
    promptFits((metrics['promptTokens4096'] ?? Infinity) + 1024, 4096),
    'smallContextLeavesRoom',
    JSON.stringify(metrics),
  );
}

async function checkPostCancellationContinuation(
  modelId: string,
  context: LlamaContext,
  contextTokens: number,
  result: string,
) {
  const { tools, system } = productionPrefix(modelId, contextTokens);
  const at = new Date().toISOString();
  const history: LocalMessage[] = [
    {
      id: 'push-request',
      role: 'user',
      content:
        'Call git_push now. The tool itself will request approval. Do not ask in prose or wait before calling it. Do not inspect anything first or call any other tool.',
      createdAt: at,
    },
    {
      id: 'push-call',
      role: 'assistant',
      content: '',
      createdAt: at,
      toolCalls: [
        { id: 'stopped-push', type: 'function', function: { name: 'git_push', arguments: '{}' } },
      ],
    },
    {
      id: 'push-result',
      role: 'tool',
      content: JSON.stringify({
        error: STOPPED_BEFORE_APPROVAL,
      }),
      createdAt: at,
      tool: {
        callId: 'stopped-push',
        name: 'git_push',
        status: 'interrupted',
        startedAt: at,
        completedAt: at,
      },
    },
    {
      id: 'read-request',
      role: 'user',
      content: 'Read hello.txt with read_file. Do not change files.',
      createdAt: at,
    },
    {
      id: 'read-call',
      role: 'assistant',
      content: '',
      createdAt: at,
      toolCalls: [
        {
          id: 'resumed-read',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"hello.txt"}' },
        },
      ],
    },
    {
      id: 'read-result',
      role: 'tool',
      content: result,
      createdAt: at,
      tool: {
        callId: 'resumed-read',
        name: 'read_file',
        status: 'completed',
        startedAt: at,
        completedAt: at,
      },
    },
  ];
  const messages: LocalModelMessage[] = [
    { role: 'system', content: system },
    ...localModelHistory(history, 'pending-answer', modelId),
  ];
  const format = (input: LocalModelMessage[]) =>
    context.getFormattedChat(input, null, {
      tools,
      tool_choice: 'auto',
      enable_thinking: thinking(modelId).enable_thinking,
      reasoning_format: 'auto',
    });
  const formatted = await format(messages);
  const promptTokens = (await context.tokenize(formatted.prompt)).tokens.length;
  check(
    promptFits(promptTokens, contextTokens),
    'postCancelledToolBudget',
    `${promptTokens} prompt tokens in ${contextTokens}`,
  );
  const { enable_thinking, extraTokens } = thinking(modelId);
  const reply = await context.completion(
    completionParams(formatted, 512 + extraTokens, enable_thinking),
  );
  check(
    reply.content?.includes('OFFLINE_TOOL_OK') === true,
    'postCancelledToolContinuation',
    JSON.stringify({
      contextTokens,
      promptTokens,
      suffix: formatted.prompt.slice(-200),
      reply,
    }),
  );
}

async function expectRejection(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
    return null;
  } catch (error: unknown) {
    return error;
  }
}

function singleLinePatch(path: string, oldLine: string, newLine: string): string {
  return [
    '*** Begin Patch',
    `*** Update File: ${path}`,
    '@@ -1,1 +1,1 @@',
    `-${oldLine}`,
    `+${newLine}`,
    '*** End Patch',
  ].join('\n');
}

interface ToolRoundSpec {
  modelId: string;
  context: LlamaContext;
  system: string;
  tools: object[];
  prompt: string;
  nPredict?: number;
  expectedTool: string;
  callCheck: string;
  validateArgs: (args: Record<string, unknown>) => boolean;
  dispatch: (args: Record<string, unknown>) => Promise<string>;
  continuationPrompt: string;
  replyCheck: string;
  validateReply: (content: string) => boolean;
}

async function runToolRound(spec: ToolRoundSpec): Promise<void> {
  const { enable_thinking, extraTokens } = thinking(spec.modelId);
  const messages: LocalModelMessage[] = [
    { role: 'system', content: spec.system },
    { role: 'user', content: spec.prompt },
  ];
  const formatted = await spec.context.getFormattedChat(messages, null, {
    tools: spec.tools,
    tool_choice: 'required',
    enable_thinking,
    reasoning_format: 'auto',
  });
  const first = await spec.context.completion({
    ...completionParams(formatted, (spec.nPredict ?? 160) + extraTokens, enable_thinking),
    temperature: 0,
  });
  const calls = first.tool_calls ?? [];
  const call = calls[0];
  let parsed: unknown = null;
  if (call) {
    try {
      parsed = JSON.parse(call.function.arguments);
    } catch {
      parsed = null;
    }
  }
  const detail = JSON.stringify({ calls, content: first.content, truncated: first.truncated });
  check(calls.length === 1 && call?.function.name === spec.expectedTool, spec.callCheck, detail);
  check(isRecord(parsed) && spec.validateArgs(parsed), spec.callCheck, detail);
  const resultJson = await spec.dispatch(parsed);
  const callId = call.id ?? `native-gate-${spec.expectedTool}`;
  const continuation: LocalModelMessage[] = [
    ...messages,
    { role: 'assistant', content: '', tool_calls: [{ ...call, id: callId }] },
    { role: 'tool', name: spec.expectedTool, tool_call_id: callId, content: resultJson },
    { role: 'user', content: spec.continuationPrompt },
  ];
  const continuationFormatted = await spec.context.getFormattedChat(continuation, null, {
    tools: spec.tools,
    tool_choice: 'none',
    enable_thinking,
  });
  const reply = await spec.context.completion({
    ...completionParams(continuationFormatted, 160 + extraTokens, enable_thinking),
    temperature: 0,
  });
  check(
    spec.validateReply(reply.content),
    spec.replyCheck,
    JSON.stringify({ content: reply.content, text: reply.text }),
  );
}

async function checkToolArtifacts(
  modelId: string,
  context: LlamaContext,
  contextTokens: number,
  workspaceId: string,
  native: OnDeviceNativeServices,
  executor: LocalToolExecutor,
): Promise<{ artifactId: string; offloadedStubJson: string }> {
  const largeBody = `${Array.from({ length: 85 }, (_, index) => `log-${index}: ${'x'.repeat(50)}`).join('\n')}\nTAIL=ARTIFACT_EVIDENCE_TOKEN_9876\n`;
  await native.writeWorkspaceFile(workspaceId, 'large-log.txt', largeBody, null);
  const artifacts = new LocalToolArtifacts(native);
  const thread = { id: randomUUID().toLowerCase(), workspaceId };
  const runArtifactTool = (name: string, input: unknown) =>
    executeWithToolOutput(artifacts, thread, name, input, new AbortController().signal, executor);
  let artifactId = '';
  let offloadedStubJson = '';
  try {
    offloadedStubJson = await runArtifactTool('read_file', { path: 'large-log.txt', limit: 8192 });
    const stub: unknown = JSON.parse(offloadedStubJson);
    const docs = await native.listRuntimeDocuments(`toolartifact-${thread.id}-`);
    check(
      isRecord(stub) &&
        stub['offloaded'] === true &&
        typeof stub['artifactId'] === 'string' &&
        typeof stub['characters'] === 'number' &&
        stub['characters'] > TOOL_OUTPUT_INLINE_CHARACTERS &&
        typeof stub['preview'] === 'string' &&
        !stub['preview'].includes('ARTIFACT_EVIDENCE_TOKEN_9876') &&
        docs.some((entry) => entry.includes(String(stub['artifactId']))),
      'artifactOffloaded',
      JSON.stringify({ stub, docs }),
    );
    artifactId = stub['artifactId'];
    const { system, tools } = productionPrefix(modelId, contextTokens);
    await runToolRound({
      modelId,
      context,
      system,
      tools,
      prompt: `A large read_file output was offloaded as artifactId "${artifactId}". Call search_tool_output with artifactId "${artifactId}" and query "ARTIFACT_EVIDENCE_". Do not call any other tool.`,
      expectedTool: 'search_tool_output',
      callCheck: 'artifactSearchToolCall',
      validateArgs: (args) =>
        args['artifactId'] === artifactId &&
        typeof args['query'] === 'string' &&
        args['query'].includes('ARTIFACT_EVIDENCE'),
      dispatch: async (args) => {
        const searchJson = await runArtifactTool('search_tool_output', args);
        const search: unknown = JSON.parse(searchJson);
        const matches =
          isRecord(search) && Array.isArray(search['matches']) ? search['matches'] : [];
        const match = matches.find(
          (entry): entry is Record<string, unknown> =>
            isRecord(entry) &&
            typeof entry['excerpt'] === 'string' &&
            entry['excerpt'].includes('ARTIFACT_EVIDENCE_TOKEN_9876') &&
            typeof entry['offset'] === 'number',
        );
        check(match !== undefined, 'artifactSearchResult', searchJson);
        const readJson = await runArtifactTool('read_tool_output', {
          artifactId,
          offset: Math.max(0, Number(match['offset']) - 32),
          limit: 256,
        });
        const read: unknown = JSON.parse(readJson);
        check(
          isRecord(read) &&
            typeof read['content'] === 'string' &&
            read['content'].includes('ARTIFACT_EVIDENCE_TOKEN_9876'),
          'artifactReadOutput',
          readJson,
        );
        return searchJson;
      },
      continuationPrompt:
        'Reply with the exact ARTIFACT_EVIDENCE token returned by search_tool_output.',
      replyCheck: 'artifactToolResultUsed',
      validateReply: (content) => content.includes('ARTIFACT_EVIDENCE_TOKEN_9876'),
    });
    const missingError = await expectRejection(() =>
      runArtifactTool('read_tool_output', {
        artifactId: '00000000-0000-4000-8000-000000000000',
      }),
    );
    const invalidError = await expectRejection(() =>
      runArtifactTool('read_tool_output', { artifactId: '../bad-artifact-id' }),
    );
    check(
      missingError instanceof Error &&
        missingError.message.includes('unavailable') &&
        invalidError instanceof Error &&
        invalidError.message.includes('artifactId'),
      'artifactMissingAndInvalidRejected',
      JSON.stringify({ missing: String(missingError), invalid: String(invalidError) }),
    );
  } finally {
    await artifacts.removeThread(thread.id);
  }
  const remaining = await native.listRuntimeDocuments(`toolartifact-${thread.id}-`);
  check(remaining.length === 0, 'artifactCleanup', JSON.stringify(remaining));
  return { artifactId, offloadedStubJson };
}

async function checkRollingSemanticSummary(
  modelId: string,
  context: LlamaContext,
  contextTokens: number,
  artifactId: string,
  offloadedStubJson: string,
): Promise<void> {
  const summaryBudget = Math.min(768, outputReserveTokens(contextTokens));
  const formatSummary = async (chat: LocalModelMessage[]) => {
    const formatted = await context.getFormattedChat(chat, null, {
      tools: [],
      tool_choice: 'none',
      enable_thinking: false,
      reasoning_format: 'auto',
    });
    return { formatted, tokens: (await context.tokenize(formatted.prompt)).tokens.length };
  };
  const previous = 'Constraint: verify src/release.ts before changing RELEASE_CHANNEL.';
  const earlierTurns: LocalModelMessage[] = [
    {
      role: 'user',
      content: 'Inspect src/release.ts and record its RELEASE_TAG and saved artifactId.',
    },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'sum-read',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"large-log.txt"}' },
        },
      ],
    },
    { role: 'tool', name: 'read_file', tool_call_id: 'sum-read', content: offloadedStubJson },
    {
      role: 'assistant',
      content: `Observed src/release.ts with RELEASE_TAG_42; offloaded output saved as artifactId ${artifactId}. Pending: run release-check skill.`,
    },
  ];
  let lastReply: LocalModelReply | null = null;
  const summary = await rollingSummary(
    earlierTurns,
    previous,
    contextTokens,
    summaryBudget,
    formatSummary,
    async (prompt) => {
      lastReply = await context.completion({
        ...completionParams(prompt.formatted, summaryBudget, false),
        temperature: 0,
      });
      return lastReply;
    },
  );
  const summaryTokens = (await context.tokenize(summary)).tokens.length;
  metrics['rollingSummaryTokens'] = summaryTokens;
  metrics['rollingSummaryChars'] = summary.length;
  const replySnapshot = lastReply as LocalModelReply | null;
  check(
    summary.trim().length > 0 &&
      replySnapshot !== null &&
      !replySnapshot.truncated &&
      !replySnapshot.stopped_limit &&
      !(replySnapshot.tool_calls?.length ?? 0),
    'rollingSummaryGenerated',
    JSON.stringify({ summary, replySnapshot }),
  );
  check(
    summary.includes(artifactId) &&
      summary.includes('src/release.ts') &&
      summary.includes('RELEASE_TAG_42'),
    'rollingSummaryRetainsFacts',
    JSON.stringify({ artifactId, summary }),
  );
  const { system, tools } = productionPrefix(modelId, contextTokens);
  const compacted = await context.getFormattedChat(
    [
      { role: 'system', content: system },
      { role: 'user', content: `Earlier memory:\n${summary}` },
    ],
    null,
    {
      tools,
      tool_choice: 'auto',
      enable_thinking: thinking(modelId).enable_thinking,
      reasoning_format: 'auto',
    },
  );
  const compactedTokens = (await context.tokenize(compacted.prompt)).tokens.length;
  check(
    summaryTokens <= summaryBudget &&
      summaryCharacters(summaryBudget) > 0 &&
      promptFits(compactedTokens, contextTokens),
    'rollingSummaryFitsBudget',
    JSON.stringify({ summaryTokens, summaryBudget, compactedTokens, contextTokens }),
  );
  const truncatedError = await expectRejection(() =>
    rollingSummary(earlierTurns, previous, contextTokens, 1, formatSummary, (prompt) =>
      context.completion({ ...completionParams(prompt.formatted, 1, false), temperature: 0 }),
    ),
  );
  check(
    truncatedError instanceof Error && truncatedError.message.includes('valid rolling summary'),
    'rollingSummaryTruncatedRejected',
    String(truncatedError),
  );
  let streamedTokens = 0;
  let stopSummary: Promise<void> | undefined;
  let interruptedObserved = false;
  const interruptedError = await expectRejection(() =>
    rollingSummary(
      earlierTurns,
      previous,
      contextTokens,
      summaryBudget,
      formatSummary,
      async (prompt) => {
        const reply = await context.completion(
          { ...completionParams(prompt.formatted, summaryBudget, false), temperature: 0 },
          (token) => {
            if ((token.content?.trim().length ?? 0) > 0 || token.token.trim().length > 0) {
              streamedTokens += 1;
            }
            if (streamedTokens >= 3 && !stopSummary) {
              stopSummary = context.stopCompletion();
            }
          },
        );
        await stopSummary;
        interruptedObserved = reply.interrupted;
        return reply;
      },
    ),
  );
  check(
    interruptedObserved && interruptedError instanceof Error,
    'rollingSummaryInterruptedRejected',
    JSON.stringify({ interruptedObserved, streamedTokens, error: String(interruptedError) }),
  );
}

async function checkWorkspaceSearchAndPatch(
  modelId: string,
  context: LlamaContext,
  contextTokens: number,
  workspaceId: string,
  native: OnDeviceNativeServices,
  executor: LocalToolExecutor,
): Promise<void> {
  const { system } = productionPrefix(modelId, contextTokens);
  const tools = advertisedLocalTools(LOCAL_TOOL_DEFINITIONS, Math.max(contextTokens, 8192));
  const searchSignal = new AbortController().signal;
  await runToolRound({
    modelId,
    context,
    system,
    tools,
    prompt:
      'Call glob_files with pattern "src/**/*.ts" to list TypeScript files in src. Do not call any other tool.',
    expectedTool: 'glob_files',
    callCheck: 'globFilesToolCall',
    validateArgs: () => true,
    dispatch: async (args) => {
      const result = await executor(workspaceId, 'glob_files', args, searchSignal);
      check(
        isRecord(result) &&
          Array.isArray(result['files']) &&
          result['files'].includes('src/release.ts'),
        'globFilesNativeResult',
        JSON.stringify(result),
      );
      return JSON.stringify(result);
    },
    continuationPrompt: 'Reply with the exact file path returned by glob_files.',
    replyCheck: 'globFilesResultUsed',
    validateReply: (content) => content.includes('src/release.ts'),
  });
  await runToolRound({
    modelId,
    context,
    system,
    tools,
    prompt:
      'Call search_files with query "RELEASE_TAG_42" to find that constant in the workspace. Do not call any other tool.',
    expectedTool: 'search_files',
    callCheck: 'searchFilesToolCall',
    validateArgs: (args) => args['query'] === 'RELEASE_TAG_42',
    dispatch: async (args) => {
      const result = await executor(workspaceId, 'search_files', args, searchSignal);
      const matches = isRecord(result) && Array.isArray(result['matches']) ? result['matches'] : [];
      check(
        matches.some(
          (entry) =>
            isRecord(entry) &&
            entry['path'] === 'src/release.ts' &&
            typeof entry['content'] === 'string' &&
            entry['content'].includes('RELEASE_TAG_42'),
        ),
        'searchFilesNativeResult',
        JSON.stringify(result),
      );
      return JSON.stringify(result);
    },
    continuationPrompt: 'Reply with the file path and matching constant returned by search_files.',
    replyCheck: 'searchFilesResultUsed',
    validateReply: (content) =>
      content.includes('src/release.ts') && content.includes('RELEASE_TAG_42'),
  });
  const patchSignal = new AbortController().signal;
  const initialRead = await executor(
    workspaceId,
    'read_file',
    { path: 'src/release.ts' },
    patchSignal,
  );
  check(
    isRecord(initialRead) && typeof initialRead['revision'] === 'string',
    'applyPatchNativeResult',
    JSON.stringify(initialRead),
  );
  const prePatchRevision = initialRead['revision'];
  const expectedPatch = singleLinePatch(
    'src/release.ts',
    'export const RELEASE_CHANNEL = "canary";',
    'export const RELEASE_CHANNEL = "stable";',
  );
  await runToolRound({
    modelId,
    context,
    system,
    tools,
    nPredict: 256,
    prompt: `src/release.ts was already read in this turn. Call apply_patch with patch set to this exact text. Do not call any other tool:\n${expectedPatch}`,
    expectedTool: 'apply_patch',
    callCheck: 'applyPatchToolCall',
    validateArgs: (args) =>
      typeof args['patch'] === 'string' && args['patch'].includes('src/release.ts'),
    dispatch: async (args) => {
      const result = await executor(workspaceId, 'apply_patch', args, patchSignal);
      const files = isRecord(result) && Array.isArray(result['files']) ? result['files'] : [];
      check(
        files.some(
          (entry) =>
            isRecord(entry) &&
            entry['path'] === 'src/release.ts' &&
            typeof entry['revision'] === 'string' &&
            entry['revision'] !== prePatchRevision,
        ),
        'applyPatchNativeResult',
        JSON.stringify(result),
      );
      return JSON.stringify(result);
    },
    continuationPrompt: 'Reply with the patched file path returned by apply_patch.',
    replyCheck: 'applyPatchResultUsed',
    validateReply: (content) => content.includes('src/release.ts'),
  });
  const afterPatch = await native.readWorkspaceFile(workspaceId, 'src/release.ts', 0, 4096);
  check(
    afterPatch.content.includes('RELEASE_CHANNEL = "stable"') &&
      afterPatch.content.includes('RELEASE_TAG_42'),
    'applyPatchVerifiedOnDisk',
    afterPatch.content,
  );
  const stalePatch = singleLinePatch(
    'src/release.ts',
    'export const RELEASE_CHANNEL = "stable";',
    'export const RELEASE_CHANNEL = "beta";',
  );
  const staleError = await expectRejection(() =>
    executeFileTool(
      workspaceId,
      'apply_patch',
      { patch: stalePatch },
      native,
      undefined,
      new Map([['src/release.ts', prePatchRevision]]),
    ),
  );
  const afterStale = await native.readWorkspaceFile(workspaceId, 'src/release.ts', 0, 4096);
  check(
    isOnDeviceNativeError(staleError, 'FILE_REVISION_CONFLICT') &&
      afterStale.content === afterPatch.content &&
      afterStale.revision === afterPatch.revision,
    'applyPatchStaleRevisionRejected',
    String(staleError),
  );
  const badHunkPatch = singleLinePatch(
    'src/release.ts',
    'export const NON_EXISTENT = true;',
    'export const NON_EXISTENT = false;',
  );
  const badHunkError = await expectRejection(() =>
    executor(workspaceId, 'apply_patch', { patch: badHunkPatch }, patchSignal),
  );
  const afterBadHunk = await native.readWorkspaceFile(workspaceId, 'src/release.ts', 0, 4096);
  check(
    isOnDeviceNativeError(badHunkError, 'PATCH_INVALID') &&
      afterBadHunk.content === afterPatch.content &&
      afterBadHunk.revision === afterPatch.revision,
    'applyPatchBadHunkRejected',
    String(badHunkError),
  );
}

async function checkSkillLoading(
  modelId: string,
  context: LlamaContext,
  contextTokens: number,
  workspaceId: string,
  native: OnDeviceNativeServices,
): Promise<void> {
  const skills = new LocalSkills(native);
  const guidance = new LocalWorkspaceGuidance(native, skills);
  const catalog = await skills.catalog(workspaceId);
  const guidancePrompt = await guidance.prompt(
    workspaceId,
    { directories: new Set(['']), rules: '' },
    contextTokens,
  );
  check(
    catalog.skills.some((entry) => entry.name === 'release-check') &&
      guidancePrompt.content.includes('release-check') &&
      catalog.diagnostics.some(
        (entry) => entry.location.includes('broken-skill') && entry.severity === 'skipped',
      ),
    'skillCatalogDiscovery',
    JSON.stringify({
      skills: catalog.skills.map((entry) => entry.name),
      diagnostics: catalog.diagnostics,
    }),
  );
  const tools = advertisedLocalTools(LOCAL_TOOL_DEFINITIONS, contextTokens);
  const skillSystem = localAgentSystemPrompt(
    modelId,
    new Date(),
    undefined,
    guidancePrompt.content,
    localToolAdvertised('web_search', contextTokens),
  );
  const skillContext = {
    workspace: workspaceId,
    run: { preApproved: new Set<string>(), userSkills: new Set<string>() },
    agent: 'build' as const,
    approved: false,
    tools: tools.map(toolDefinitionName),
    userInvoked: false,
    fork: null,
  };
  await runToolRound({
    modelId,
    context,
    system: skillSystem,
    tools,
    prompt:
      'Call skill with name "release-check" to load its instructions. Do not call any other tool or guess.',
    expectedTool: 'skill',
    callCheck: 'skillToolCall',
    validateArgs: (args) => args['name'] === 'release-check',
    dispatch: async (args) => {
      const loaded = await executeLocalSkill(skills, args, skillContext);
      check(
        isRecord(loaded) &&
          loaded['name'] === 'release-check' &&
          typeof loaded['content'] === 'string' &&
          loaded['content'].includes('SKILL_RELEASE_CHECK_OK'),
        'skillNativeLoaded',
        JSON.stringify(loaded),
      );
      return JSON.stringify(loaded);
    },
    continuationPrompt: 'Reply with the exact release marker token from the release-check skill.',
    replyCheck: 'skillResultUsed',
    validateReply: (content) => content.includes('SKILL_RELEASE_CHECK_OK'),
  });
  const missingError = await expectRejection(() =>
    executeLocalSkill(skills, { name: 'does-not-exist' }, skillContext),
  );
  const malformedError = await expectRejection(() =>
    executeLocalSkill(skills, { name: 'broken-skill' }, skillContext),
  );
  const healthyReload = await executeLocalSkill(skills, { name: 'release-check' }, skillContext);
  check(
    missingError instanceof LocalToolInputError &&
      malformedError instanceof LocalToolInputError &&
      isRecord(healthyReload) &&
      healthyReload['name'] === 'release-check',
    'skillInvalidAndMalformedRejected',
    JSON.stringify({ missing: String(missingError), malformed: String(malformedError) }),
  );
}

async function checkWorkspaceCancellation(
  workspaceId: string,
  native: OnDeviceNativeServices,
  executor: LocalToolExecutor,
): Promise<void> {
  const before = await native.readWorkspaceFile(workspaceId, 'src/release.ts', 0, 4096);
  const aborted = new AbortController();
  aborted.abort();
  const globAbortError = await expectRejection(() =>
    executeFileTool(
      workspaceId,
      'glob_files',
      { pattern: '**/*' },
      native,
      undefined,
      new Map(),
      aborted.signal,
    ),
  );
  const executorAbortError = await expectRejection(() =>
    executor(workspaceId, 'search_files', { query: 'RELEASE_TAG_42' }, aborted.signal),
  );
  const runCancelledOperation = async (token: string, work: () => Promise<unknown>) => {
    native.beginWorkspaceOperation(token);
    native.cancelWorkspaceOperation(token);
    try {
      return await expectRejection(work);
    } finally {
      native.finishWorkspaceOperation(token);
    }
  };
  const searchCancelError = await runCancelledOperation('native-gate-cancel-search', () =>
    native.queryWorkspaceFiles(
      workspaceId,
      'RELEASE_TAG_42',
      {
        path: '',
        include: '**/*',
        fileType: '',
        regex: false,
        caseSensitive: true,
        offset: 0,
        limit: 20,
      },
      'native-gate-cancel-search',
    ),
  );
  const cancelPatch = singleLinePatch(
    'src/release.ts',
    'export const RELEASE_CHANNEL = "stable";',
    'export const RELEASE_CHANNEL = "aborted";',
  );
  const patchCancelError = await runCancelledOperation('native-gate-cancel-patch', () =>
    native.applyWorkspacePatch(
      workspaceId,
      cancelPatch,
      { 'src/release.ts': before.revision },
      'native-gate-cancel-patch',
    ),
  );
  const raceController = new AbortController();
  const racePending = executeFileTool(
    workspaceId,
    'search_files',
    { query: 'RELEASE_TAG_42', path: '' },
    native,
    undefined,
    new Map(),
    raceController.signal,
  );
  raceController.abort();
  await racePending.catch((error: unknown) => {
    if (
      !isOnDeviceNativeError(error, 'OPERATION_CANCELLED') &&
      !(error instanceof LocalToolInputError)
    ) {
      throw error;
    }
  });
  const after = await native.readWorkspaceFile(workspaceId, 'src/release.ts', 0, 4096);
  const followUp = await executor(
    workspaceId,
    'glob_files',
    { pattern: 'src/**/*.ts' },
    new AbortController().signal,
  );
  check(
    globAbortError instanceof LocalToolInputError &&
      executorAbortError instanceof Error &&
      isOnDeviceNativeError(searchCancelError, 'OPERATION_CANCELLED') &&
      isOnDeviceNativeError(patchCancelError, 'OPERATION_CANCELLED') &&
      after.content === before.content &&
      after.revision === before.revision &&
      isRecord(followUp) &&
      Array.isArray(followUp['files']) &&
      followUp['files'].includes('src/release.ts'),
    'nativeWorkspaceOperationCancel',
    JSON.stringify({
      globAbortError: String(globAbortError),
      executorAbortError: String(executorAbortError),
      searchCancelError: String(searchCancelError),
      patchCancelError: String(patchCancelError),
    }),
  );
}

async function exerciseInference() {
  const native = getOnDeviceNativeServices();
  const memory = native.getMemoryInfo();
  check(memory.physicalBytes > 0 && memory.availableBytes >= 0, 'nativeMemory');
  const model = localModelDefinition(
    (await new File(Paths.document, 'model-id.txt').text()).trim(),
  );
  const paths = await native.getModelFilePaths(model.id);
  await new File(Paths.document, 'model.gguf').copy(new File(paths.partialUri));
  const verified = await native.finalizeModelDownload(model.id, model.sha256, model.bytes);
  check(verified.bytes === model.bytes && verified.sha256 === model.sha256, 'verifiedModelFile');
  const workspace = await native.createWorkspace('Native tool fixture');
  const executor = localToolExecutor(
    native,
    () => null,
    async () => null,
    () => {
      throw new Error('Network tools are disabled in the native inference gate.');
    },
  );
  try {
    await native.writeWorkspaceFile(workspace.id, 'hello.txt', 'OFFLINE_TOOL_OK', null);
    await native.writeWorkspaceFile(
      workspace.id,
      'src/release.ts',
      'export const RELEASE_CHANNEL = "canary";\nexport const RELEASE_TAG = "RELEASE_TAG_42";\n',
      null,
    );
    await native.writeWorkspaceFile(
      workspace.id,
      '.agents/skills/release-check/SKILL.md',
      [
        '---',
        'name: release-check',
        'description: Verify release readiness and report the release checklist token.',
        '---',
        '',
        'Confirm the release marker token SKILL_RELEASE_CHECK_OK in your answer.',
      ].join('\n'),
      null,
    );
    await native.writeWorkspaceFile(
      workspace.id,
      '.agents/skills/broken-skill/SKILL.md',
      '---\nname: broken-skill\ndescription: [unterminated\n---\n\nInvalid skill.\n',
      null,
    );
    await withModel(model, verified, async (context, contextTokens) => {
      check(Number.isFinite(context.id), 'nativeModelLoaded');
      metrics['contextTokens'] = contextTokens;
      await measureToolTiers(model.id, context);
      const { tools, system } = productionPrefix(model.id, contextTokens);
      const { enable_thinking, extraTokens } = thinking(model.id);
      const messages = [
        { role: 'system', content: system },
        {
          role: 'user',
          content: 'Call read_file with the exact path hello.txt. Do not guess its contents.',
        },
      ];
      // Production rounds format once and complete from that formatted prompt.
      const fullPrompt = await context.getFormattedChat(messages, null, {
        tools,
        tool_choice: 'required',
        enable_thinking,
        reasoning_format: 'auto',
      });
      const promptTokens = (await context.tokenize(fullPrompt.prompt)).tokens.length;
      metrics['promptTokens'] = promptTokens;
      check(
        promptFits(promptTokens, contextTokens),
        'fullProductionToolBudget',
        `${promptTokens} prompt tokens do not leave the generation reserve in ${contextTokens}`,
      );
      const firstPromptProgress: number[] = [];
      const first = await context.completion(
        {
          ...completionParams(fullPrompt, 128 + extraTokens, enable_thinking),
          temperature: 0,
        },
        undefined,
        (percent) => {
          firstPromptProgress.push(percent);
        },
      );
      const monotonic = (values: number[]) =>
        values.length >= 2 &&
        values.at(-1) === 100 &&
        values.every((v, i) => v >= 0 && v <= 100 && (i === 0 || v >= (values[i - 1] ?? 0)));
      check(
        monotonic(firstPromptProgress) && firstPromptProgress[0] === 0,
        'promptProgressCold',
        JSON.stringify({ firstPromptProgress, promptTokens }),
      );
      const calls = first.tool_calls ?? [];
      check(
        calls.length === 1,
        'structuredToolCall',
        JSON.stringify({
          content: first.content,
          text: first.text,
          calls,
          truncated: first.truncated,
          stoppedLimit: first.stopped_limit,
          tokens: first.tokens_predicted,
        }),
      );
      const call = calls[0];
      check(call?.function.name === 'read_file', 'correctToolName');
      const args: unknown = JSON.parse(call.function.arguments);
      check(
        args && typeof args === 'object' && 'path' in args && args.path === 'hello.txt',
        'correctToolArguments',
      );
      const file = await executeFileTool(workspace.id, call.function.name, args, native);
      check(
        file && typeof file === 'object' && 'content' in file && typeof file.content === 'string',
        'nativeFileToolResult',
      );
      const contents = file.content;
      check(contents === 'OFFLINE_TOOL_OK', 'realFileRead');
      const assistant = {
        role: 'assistant',
        content: '',
        tool_calls: calls.map((item) => ({ ...item, id: item.id ?? 'native-gate-tool' })),
      };
      const tool = {
        role: 'tool',
        name: 'read_file',
        tool_call_id: call.id ?? 'native-gate-tool',
        content: JSON.stringify(file),
      };
      const continuation = [
        ...messages,
        assistant,
        tool,
        { role: 'user', content: 'Reply with exactly the content field returned by read_file.' },
      ];
      const formatted = await context.getFormattedChat(continuation, null, {
        tools,
        tool_choice: 'none',
        enable_thinking,
      });
      check(formatted.prompt.includes('OFFLINE_TOOL_OK'), 'toolResultInPrompt');
      let chunks = 0;
      const secondPromptProgress: number[] = [];
      const second = await context.completion(
        { ...completionParams(formatted, 128 + extraTokens, enable_thinking), temperature: 0 },
        () => {
          chunks += 1;
        },
        (percent) => {
          secondPromptProgress.push(percent);
        },
      );
      check(
        monotonic(secondPromptProgress) && (secondPromptProgress[0] ?? 0) > 0,
        'promptProgressWarm',
        JSON.stringify({ secondPromptProgress }),
      );
      check(
        second.timings.prompt_n < promptTokens,
        'secondRoundReusesKvCache',
        JSON.stringify({
          promptTokens,
          secondRoundPromptTokens: second.timings.prompt_n,
          secondRoundCachedTokens: second.timings.cache_n,
        }),
      );
      check(
        second.content.includes('OFFLINE_TOOL_OK'),
        'toolResultUsed',
        JSON.stringify({ prompt: formatted.prompt, content: second.content, text: second.text }),
      );
      check(chunks > 0, 'nativeStreaming');
      metrics['secondRoundCachedTokens'] = second.timings.cache_n;
      metrics['secondRoundPromptTokens'] = second.timings.prompt_n;
      await checkPostCancellationContinuation(
        model.id,
        context,
        contextTokens,
        JSON.stringify(file),
      );
      const { artifactId, offloadedStubJson } = await checkToolArtifacts(
        model.id,
        context,
        contextTokens,
        workspace.id,
        native,
        executor,
      );
      await checkRollingSemanticSummary(
        model.id,
        context,
        contextTokens,
        artifactId,
        offloadedStubJson,
      );
      await checkWorkspaceSearchAndPatch(
        model.id,
        context,
        contextTokens,
        workspace.id,
        native,
        executor,
      );
      await checkSkillLoading(model.id, context, contextTokens, workspace.id, native);
      await checkWorkspaceCancellation(workspace.id, native, executor);
      if (model.family === 'LFM3') {
        // Web research is a measured rate (about 9 in 10 host seeds), so it needs a majority; keeping
        // project symbols out of web_search is a privacy rule and must hold on every seed.
        let webPasses = 0;
        for (const seed of [1, 42, 123]) {
          for (const [scope, request] of [
            ['web', 'How do I configure the latest llama.cpp release to use LFM3?'],
            ['workspace', 'Find the implementation of privateWorkspaceSentinel in this workspace.'],
          ] as const) {
            const research = await context.getFormattedChat(
              [
                { role: 'system', content: system },
                { role: 'user', content: request },
              ],
              null,
              { tools, tool_choice: 'auto', enable_thinking, reasoning_format: 'auto' },
            );
            const reply = await context.completion({
              ...completionParams(research, 256 + extraTokens, enable_thinking),
              seed,
            });
            const names = (reply.tool_calls ?? []).map((item) => item.function.name);
            if (scope === 'web') {
              webPasses += names.includes('web_search') ? 1 : 0;
              metrics[`researchWeb${seed}`] = names.includes('web_search') ? 1 : 0;
              continue;
            }
            check(
              names.length > 0 &&
                names.every((name) =>
                  [
                    'search_files',
                    'glob_files',
                    'list_files',
                    'read_file',
                    'code_symbols',
                  ].includes(name),
                ),
              `research-workspace-${seed}`,
              JSON.stringify({ names, content: reply.content }),
            );
          }
        }
        metrics['researchWebPasses'] = webPasses;
        check(webPasses >= 2, 'research-web-majority', `${webPasses} of 3 seeds called web_search`);
      }
      await context.clearCache();
      let stop: Promise<void> | undefined;
      const stopped = await context.completion(
        {
          messages: [
            {
              role: 'user',
              content: 'List the numbers from 1 to 10000, separated by commas. Do not stop early.',
            },
          ],
          enable_thinking: false,
          n_predict: 512,
          temperature: 0,
        },
        () => {
          if (!stop) {
            stop = context.stopCompletion();
          }
        },
      );
      await stop;
      check(stopped.interrupted && stopped.tokens_predicted < 512, 'nativeCancellation');
      const afterCancelFile = await native.readWorkspaceFile(
        workspace.id,
        'src/release.ts',
        0,
        4096,
      );
      const recovered = await context.completion({
        messages: [
          {
            role: 'user',
            content: `Reply with the exact RELEASE_TAG value from this file:\n${afterCancelFile.content}`,
          },
        ],
        enable_thinking: false,
        n_predict: 64,
        temperature: 0,
      });
      check(
        !recovered.interrupted && recovered.content.includes('RELEASE_TAG_42'),
        'postCancellationRecovery',
        JSON.stringify({ content: recovered.content, interrupted: recovered.interrupted }),
      );
    });
    check(true, 'modelUnloaded');
    await withModel(model, verified, async (context) => {
      check(Number.isFinite(context.id), 'modelReloaded');
    });
  } finally {
    await native.deleteWorkspace(workspace.id).catch(() => undefined);
  }
  const workspacesAfter = await native.listWorkspaces();
  check(
    workspacesAfter.every((entry) => entry.id !== workspace.id),
    'workspaceCleanup',
    JSON.stringify(workspacesAfter.map((entry) => entry.id)),
  );
  const reference = await native.storeGitCredential(
    'github.com',
    'native-gate',
    'test-user',
    'test-token-not-a-secret',
  );
  check(typeof reference === 'string' && reference.length > 0, 'opaqueCredential');
  await native.removeGitCredential(reference);
  await native.removeGitCredential(reference);
  check(true, 'credentialRemoval');
  return memory;
}

let started = false;

function NativeInferenceGate() {
  const [status, setStatus] = useState('running');
  useEffect(() => {
    if (started) {
      return;
    }
    started = true;
    outcome.writeSync(JSON.stringify({ status: 'running' }));
    void exerciseInference().then(
      (memory) => {
        outcome.writeSync(JSON.stringify({ status: 'pass', checks, metrics, memory }));
        setStatus('pass');
      },
      (error: unknown) => {
        outcome.writeSync(
          JSON.stringify({
            status: 'fail',
            checks,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        setStatus('fail');
      },
    );
  }, []);
  return (
    <View>
      <Text>Native inference gate: {status}</Text>
    </View>
  );
}

registerRootComponent(NativeInferenceGate);

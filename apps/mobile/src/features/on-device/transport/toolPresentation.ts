import type { ChatToolKind, ChatToolStatus } from '@bridge/types/types';
import type { LocalMessage, LocalThread, LocalToolCall } from '../runtime/types';

const TOOL_VERBS: Record<
  string,
  { kind: ChatToolKind; verb: string; activity: string; pathKey?: string }
> = {
  list_directory: { kind: 'read', verb: 'List', activity: 'Listing', pathKey: 'path' },
  read_file: { kind: 'read', verb: 'Read', activity: 'Reading', pathKey: 'path' },
  write_file: { kind: 'edit', verb: 'Write', activity: 'Writing', pathKey: 'path' },
  edit_file: { kind: 'edit', verb: 'Edit', activity: 'Editing', pathKey: 'path' },
  rename_path: { kind: 'move', verb: 'Rename', activity: 'Renaming', pathKey: 'path' },
  delete_path: { kind: 'delete', verb: 'Delete', activity: 'Deleting', pathKey: 'path' },
  glob_files: { kind: 'search', verb: 'Find files', activity: 'Finding files', pathKey: 'pattern' },
  search_files: { kind: 'search', verb: 'Search', activity: 'Searching', pathKey: 'query' },
  apply_patch: { kind: 'edit', verb: 'Apply patch', activity: 'Applying patch' },
  format_file: { kind: 'edit', verb: 'Format', activity: 'Formatting', pathKey: 'path' },
  code_diagnostics: {
    kind: 'read',
    verb: 'Check diagnostics',
    activity: 'Checking diagnostics',
    pathKey: 'path',
  },
  code_definitions: {
    kind: 'read',
    verb: 'Find definitions',
    activity: 'Finding definitions',
    pathKey: 'path',
  },
  code_references: {
    kind: 'read',
    verb: 'Find references',
    activity: 'Finding references',
    pathKey: 'path',
  },
  code_symbols: {
    kind: 'read',
    verb: 'List symbols',
    activity: 'Listing symbols',
    pathKey: 'path',
  },
  read_tool_output: { kind: 'read', verb: 'Read saved output', activity: 'Reading saved output' },
  search_tool_output: {
    kind: 'search',
    verb: 'Search saved output',
    activity: 'Searching saved output',
    pathKey: 'query',
  },
  git_status: { kind: 'read', verb: 'Git status', activity: 'Checking Git status' },
  git_diff: { kind: 'read', verb: 'Git diff', activity: 'Reading the Git diff' },
  git_history: { kind: 'read', verb: 'Git history', activity: 'Reading Git history' },
  git_stage: { kind: 'other', verb: 'Git stage', activity: 'Staging', pathKey: 'path' },
  git_commit: { kind: 'other', verb: 'Git commit', activity: 'Committing' },
  git_push: { kind: 'other', verb: 'Git push', activity: 'Pushing' },
  web_fetch: { kind: 'fetch', verb: 'Fetch', activity: 'Fetching', pathKey: 'url' },
  web_search: { kind: 'search', verb: 'Search web', activity: 'Searching web', pathKey: 'query' },
  ask_user: { kind: 'think', verb: 'Ask user', activity: 'Waiting for answers' },
  todo_read: { kind: 'think', verb: 'Todo read', activity: 'Reading tasks' },
  todo_write: { kind: 'think', verb: 'Todo write', activity: 'Updating tasks' },
  skill: { kind: 'read', verb: 'Read skill', activity: 'Loading skill', pathKey: 'name' },
  'skill:save': { kind: 'edit', verb: 'Save skill', activity: 'Saving skill', pathKey: 'name' },
  'skill:delete': {
    kind: 'delete',
    verb: 'Delete skill',
    activity: 'Deleting skill',
    pathKey: 'name',
  },
  // Not "task": the shared snapshot mapper would turn that title into an empty sub-agent card.
  task: { kind: 'other', verb: 'Run sub-agents', activity: 'Starting sub-agents' },
  read_child: { kind: 'read', verb: 'Read sub-agent', activity: 'Reading sub-agent' },
};

function toolKey(name: string, argumentsJson: string | null): string {
  const action = name === 'skill' ? toolArgument(argumentsJson, 'action') : null;
  return action === 'save' || action === 'delete' ? `skill:${action}` : name;
}

/**
 * Human title, in-progress activity, and kind for a local tool call. Wave-2 chat parity extends
 * this single function instead of special-casing local tools in the transcript.
 */
export function describeLocalTool(
  name: string,
  argumentsJson: string | null,
): { kind: ChatToolKind; title: string; activity: string } {
  const key = toolKey(name, argumentsJson);
  const known = TOOL_VERBS[key];
  if (!known) {
    const readable = name.replace(/_/g, ' ').trim() || 'tool';
    return { kind: 'other', title: name, activity: `Running ${readable}` };
  }
  let subject = known.pathKey ? toolArgument(argumentsJson, known.pathKey) : null;
  if (key === 'list_directory' && (subject === null || subject === '.')) {
    subject = 'workspace root';
  } else if (key === 'skill' && subject === null) {
    subject = 'list';
  }
  const quoted = subject && known.pathKey === 'query' ? `“${subject}”` : subject;
  return {
    kind: known.kind,
    title: quoted ? `${known.verb} ${quoted}` : known.verb,
    activity: quoted ? `${known.activity} ${quoted}` : known.activity,
  };
}

function toolArgument(argumentsJson: string | null, key: string): string | null {
  if (!argumentsJson) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(argumentsJson);
    const value =
      parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>)[key] : null;
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

/**
 * A local tool status on the wire, as the Rust bridge sends it: an interrupted call keeps ACP's
 * `failed` status (installed clients map unknown statuses to `pending`) plus `interrupted: true`.
 */
export function localToolStatus(status: NonNullable<LocalMessage['tool']>['status']): {
  status: Exclude<ChatToolStatus, 'interrupted'>;
  interrupted?: true;
} {
  switch (status) {
    case 'running':
      return { status: 'in_progress' };
    case 'interrupted':
      return { status: 'failed', interrupted: true };
    default:
      return { status };
  }
}

/**
 * Whether a tool message is a transcript row of its own, live and in snapshots alike. A `task` call
 * is presented by the sub-agent cards of the children it started, as ACP presents a sub-agent
 * session; it gets a row only once it settles without starting any (refused, stopped before
 * admission, or only resuming earlier children), so its result or error stays visible.
 */
export function localToolHasRow(message: LocalMessage): boolean {
  const tool = message.tool;
  return tool?.name === 'task'
    ? !message.children?.length && tool.status !== 'running' && tool.status !== 'pending'
    : Boolean(tool);
}

/**
 * Each tool call of a thread by id (the first one wins, as a scan would find it). Build it once per
 * projection so describing every tool stays linear in the thread instead of tools × messages.
 */
export function localToolCalls(thread: Pick<LocalThread, 'messages'>): Map<string, LocalToolCall> {
  const calls = new Map<string, LocalToolCall>();
  for (const message of thread.messages) {
    for (const call of message.toolCalls ?? []) {
      if (!calls.has(call.id)) {
        calls.set(call.id, call);
      }
    }
  }
  return calls;
}

type LocalToolDescription = ReturnType<typeof describeLocalTool>;

/**
 * Descriptions per call object. Runtime threads replace messages instead of mutating them, so a
 * call keeps its arguments for life, and its (possibly whole-file) arguments are parsed once.
 */
const described = new WeakMap<LocalToolCall, { name: string; value: LocalToolDescription }>();

function describeLocalToolCall(
  name: string,
  call: LocalToolCall | undefined,
): LocalToolDescription {
  if (!call) {
    return describeLocalTool(name, null);
  }
  const cached = described.get(call);
  if (cached?.name === name) {
    return cached.value;
  }
  const value = describeLocalTool(name, call.function.arguments);
  described.set(call, { name, value });
  return value;
}

export function describeLocalToolMessage(
  thread: Pick<LocalThread, 'messages'>,
  message: LocalMessage,
  calls?: ReadonlyMap<string, LocalToolCall>,
): LocalToolDescription {
  const tool = message.tool;
  if (!tool) {
    return { kind: 'other', title: 'Tool', activity: 'Running a tool' };
  }
  return describeLocalToolCall(tool.name, (calls ?? localToolCalls(thread)).get(tool.callId));
}

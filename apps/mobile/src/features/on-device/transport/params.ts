import type { ApprovalPolicy } from '@bridge/types/types';
import { LOCAL_RPC_ERROR, LocalRpcError } from './errors';

export type RpcParams = Record<string, unknown>;

export function readApprovalPolicy(params: RpcParams, required = false): ApprovalPolicy | null {
  const policy = params['approvalPolicy'];
  if (!required && (policy === undefined || policy === null)) {
    return null;
  }
  if (
    policy !== 'untrusted' &&
    policy !== 'on-request' &&
    policy !== 'on-failure' &&
    policy !== 'never'
  ) {
    throw new LocalRpcError(LOCAL_RPC_ERROR.invalidParams, 'A valid approval policy is required.', {
      error: 'on_device_failed',
    });
  }
  return policy;
}

export function readParam(params: RpcParams, key: string): string | null {
  const value = params[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Reads a workspace-relative path exactly as sent. Paths are never trimmed, because surrounding
 * whitespace is part of a valid file name; `null` means the caller omitted the path.
 */
export function readPathParam(params: RpcParams, key: string): string | null {
  const value = params[key];
  return typeof value === 'string' ? value : null;
}

export function readRecord(value: unknown): RpcParams {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as RpcParams) : {};
}

/** Text-only content sent by the shared composer. */
export function readInputText(params: RpcParams): string {
  const input = Array.isArray(params['input']) ? params['input'] : [];
  return input
    .map((entry) => readRecord(entry))
    .filter((entry) => entry['type'] === 'text' && typeof entry['text'] === 'string')
    .map((entry) => entry['text'] as string)
    .join('\n');
}

export interface LocalTurnInputBlock {
  type?: string;
  text?: string;
  path?: string;
  url?: string;
  name?: string;
}

/** Input blocks from a `turn/start` payload, when present. */
export function readInputBlocks(params: RpcParams): LocalTurnInputBlock[] {
  const input = Array.isArray(params['input']) ? params['input'] : [];
  return input
    .map((entry) => readRecord(entry))
    .filter((entry) => typeof entry['type'] === 'string')
    .map((entry) => ({
      type: entry['type'] as string,
      ...(typeof entry['text'] === 'string' ? { text: entry['text'] } : {}),
      ...(typeof entry['path'] === 'string' ? { path: entry['path'] } : {}),
      ...(typeof entry['url'] === 'string' ? { url: entry['url'] } : {}),
      ...(typeof entry['name'] === 'string' ? { name: entry['name'] } : {}),
    }));
}

/** Workspace paths attached as `mention` input blocks. */
export function readInputMentions(params: RpcParams): string[] {
  return readInputBlocks(params).flatMap((entry) => {
    const path = entry.type === 'mention' ? entry.path?.trim() : undefined;
    return path ? [path] : [];
  });
}

function normalizeLocalMentionPath(rawPath: string, workspacePath?: string | null): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return null;
  }
  const root = workspacePath?.trim().replace(/\/+$/u, '');
  if (root) {
    if (trimmed === root || trimmed === `${root}/`) {
      return '.';
    }
    if (trimmed.startsWith(`${root}/`)) {
      return trimmed.slice(root.length + 1).replace(/^\/+/u, '') || '.';
    }
  }
  return trimmed;
}

/**
 * Formats user text plus any workspace file mentions from `turn/start` into the single string
 * stored in the local thread and passed to the on-device model. Mentions inside the active
 * workspace are stripped to workspace-relative paths so the model can pass them straight to
 * `read_file`, while `[file: ...]` markers render as attachment chips in the transcript.
 */
export function formatLocalTurnInput(
  text: string,
  params: RpcParams,
  workspacePath?: string | null,
): string {
  const body = text.trim();
  if (!body) {
    return '';
  }
  const mentions = readInputMentions(params)
    .map((path) => normalizeLocalMentionPath(path, workspacePath))
    .filter((path): path is string => path !== null)
    .map((path) => `[file: ${path}]`);
  return [body, ...mentions].join('\n');
}

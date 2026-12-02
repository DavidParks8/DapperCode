/* eslint-disable @typescript-eslint/require-await -- the fake mirrors the async port contract */
import type { LocalWorkspace } from '../workspaces/types';
import type { LocalGitPort } from './port';

/** Default scripted Git port for `FakeAgentPort` in transport and shell tests. */
export function createFakeGitPort(
  calls: string[],
  workspaces: () => readonly LocalWorkspace[],
): LocalGitPort {
  const record =
    (prefix: string) =>
    async (...args: unknown[]) => {
      calls.push(`${prefix}:${JSON.stringify(args)}`);
    };
  return {
    status: async () => ({
      branch: 'main',
      clean: false,
      raw: ' M README.md',
      files: [
        {
          path: 'README.md',
          indexStatus: ' ',
          worktreeStatus: 'M',
          staged: false,
          unstaged: true,
          untracked: false,
        },
      ],
      truncated: false,
      totalFiles: 1,
      omittedFiles: 0,
      maxFiles: 500,
      maxBytes: 1_000_000,
      stagedFiles: 0,
      hasOrigin: false,
      origin: null,
      upstream: null,
      ahead: null,
      behind: null,
      detached: false,
      unborn: false,
    }),
    diff: async () => ({
      diff: 'diff --git a/README.md b/README.md\n+hello\n',
      truncated: false,
      originalBytes: 40,
      returnedBytes: 40,
      maxBytes: 1_000_000,
    }),
    history: async () => ({
      commits: [1, 2, 3].map((index) => ({
        hash: `hash-${String(index)}`,
        shortHash: `h${String(index)}`,
        subject: `Commit ${String(index)}`,
        authorName: 'Ada',
        authoredAt: '2026-10-01T00:00:00.000Z',
        refNames: [],
        isHead: index === 1,
      })),
    }),
    branches: async () => ({ branches: [{ name: 'main', remote: false, current: true }] }),
    stage: record('git.stage'),
    unstage: record('git.unstage'),
    commit: record('git.commit'),
    switchBranch: record('git.switchBranch'),
    push: record('git.push'),
    fetch: record('git.fetch'),
    pull: async (...args: unknown[]) => {
      calls.push(`git.pull:${JSON.stringify(args)}`);
      return { outcome: 'fast-forwarded', from: 'aaaaaaa', to: 'bbbbbbbbbb' };
    },
    init: async (id: string, ...args: unknown[]) => {
      calls.push(`git.init:${JSON.stringify([id, ...args])}`);
      const workspace = workspaces().find((entry) => entry.id === id);
      return { id, name: workspace?.name ?? id, isRepository: true };
    },
    discard: record('git.discard'),
    createBranch: record('git.createBranch'),
  };
}

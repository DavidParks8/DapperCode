jest.mock('expo-router', () => jest.requireActual('@shared/testing/expoRouterMock'));
jest.mock('../../features/on-device/runtime/OnDeviceProvider', () => {
  const React = jest.requireActual('react');
  const listeners = new Set<() => void>();
  const state = {
    downloaded: true,
    workspaces: [{ id: 'ws-one', name: 'Demo', isRepository: true }],
    legacy: new Map<string, string>(),
    issues: [] as { id: string; message: string }[],
    threads: [] as { messages: unknown[] }[],
    preferredWorkspaceId: null as string | null,
  };
  const revision = { value: 0 };
  const runtime = {
    id: 'runtime',
    preferences: () => ({
      modelId: 'qwen3-1.7b-q4-k-m',
      workspaceId: state.preferredWorkspaceId,
    }),
    threads: { list: () => state.threads },
    downloads: {
      snapshot: () => ({ phase: state.downloaded ? 'ready' : 'idle', bytesWritten: 0 }),
    },
    workspaces: () => state.workspaces,
    loop: {
      snapshot: () => ({
        phase: 'idle',
        threadId: null,
        turnId: null,
        toolName: null,
        approval: null,
      }),
    },
    models: {
      snapshot: () => ({
        phase: 'empty',
        modelId: null,
        progress: 0,
        error: null,
        contextTokens: null,
      }),
    },
    workspaceActivity: () => null,
    legacyDrafts: () => state.legacy,
    issues: () => state.issues,
    report: jest.fn(),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    version: () => revision.value,
    change: (update: Partial<typeof state>) => {
      Object.assign(state, update);
      revision.value += 1;
      for (const listener of [...listeners]) {
        listener();
      }
    },
  };
  return {
    mockRuntime: runtime,
    OnDeviceProvider: ({ children }: { children: unknown }) =>
      React.createElement(React.Fragment, null, children),
    useOnDeviceRuntime: () => runtime,
  };
});
jest.mock('./localDraftImport', () => ({ importLegacyLocalDrafts: jest.fn() }));
jest.mock('../../features/on-device/transport/runtimePort', () => {
  const { FakeAgentPort } = jest.requireActual('../../features/on-device/transport/testing');
  return { createRuntimeAgentPort: () => new FakeAgentPort() };
});

import { router } from 'expo-router';
import { AccessibilityInfo } from 'react-native';
import renderer, { act, type ReactTestRenderer } from 'react-test-renderer';

import { createDefaultAppStateData } from '@shell/state/appState';
import { appStateSnapshotAtom } from '@shell/state/appState/atoms';
import { localProfileAvailableAtom, wsClientAtom } from '@shell/state/bridge/atoms';
import { defaultStartCwdAtom, localSetupCompletedAtom } from '@shell/state/appState/settings';
import {
  localAgentPresenceAtom,
  localRuntimeAtom,
  localTransportAtom,
} from '@shell/state/local/atoms';
import { LOCAL_PROFILE_ID } from '@shell/state/localProfile';
import { createTestStore, withAppStore } from '@shell/state/testing';
import {
  localWorkspaceIdForPath,
  localWorkspacePaths,
} from '../../features/on-device/transport/wire';
import { importLegacyLocalDrafts } from './localDraftImport';
import { LocalRuntimeHost } from './LocalRuntimeHost';

type MockRuntime = {
  change: (update: Record<string, unknown>) => void;
  report: jest.Mock;
};
const mockRuntime = () =>
  jest.requireMock<{ mockRuntime: MockRuntime }>(
    '../../features/on-device/runtime/OnDeviceProvider',
  ).mockRuntime;

function storeWith(activeProfileId: string | null, available = true) {
  const data = createDefaultAppStateData();
  data.bridgeProfiles = {
    activeProfileId,
    profiles: [
      {
        id: 'bridge-1',
        name: 'Desk',
        bridgeUrl: 'https://desk.test',
        bridgeToken: 'token',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  };
  const store = createTestStore({ data });
  store.set(localProfileAvailableAtom, available);
  return store;
}

function setActive(store: ReturnType<typeof storeWith>, activeProfileId: string | null) {
  const snapshot = store.get(appStateSnapshotAtom);
  store.set(appStateSnapshotAtom, {
    ...snapshot,
    data: {
      ...snapshot.data,
      bridgeProfiles: { ...snapshot.data.bridgeProfiles, activeProfileId },
    },
  });
}

function render(store: ReturnType<typeof storeWith>): ReactTestRenderer {
  let tree: ReactTestRenderer | undefined;
  act(() => {
    tree = renderer.create(withAppStore(store, <LocalRuntimeHost />));
  });
  return tree!;
}

describe('LocalRuntimeHost', () => {
  beforeEach(() => {
    act(() => router.replace('/profiles/bridge-1/chats/new'));
  });

  it('keeps the local runtime alive across bridge and local profiles, and disposes when closed', () => {
    const store = storeWith('bridge-1');
    const tree = render(store);
    const transport = store.get(localTransportAtom);
    expect(transport?.isConnected).toBe(true);
    expect(store.get(localRuntimeAtom)).toMatchObject({ id: 'runtime' });
    expect(store.get(wsClientAtom)).not.toBe(transport);

    act(() => setActive(store, LOCAL_PROFILE_ID));
    expect(store.get(localTransportAtom)).toBe(transport);
    expect(store.get(wsClientAtom)).toBe(transport);

    // Returning to a desktop bridge keeps the local runtime alive for the unified sessions list.
    act(() => setActive(store, 'bridge-1'));
    expect(store.get(localTransportAtom)).toBe(transport);
    expect(store.get(localRuntimeAtom)).toMatchObject({ id: 'runtime' });

    // Closing the active profile disposes the local runtime and transport cleanly.
    act(() => setActive(store, null));
    expect(store.get(localTransportAtom)).toBeNull();
    expect(store.get(localRuntimeAtom)).toBeNull();
    expect(transport?.isConnected).toBe(false);
    act(() => tree.unmount());
  });

  it('publishes the local agent status and new-chat readiness, and seeds the workspace', () => {
    const { mockRuntime } = jest.requireMock<{
      mockRuntime: { change: (update: Record<string, unknown>) => void };
    }>('../../features/on-device/runtime/OnDeviceProvider');
    const store = storeWith(LOCAL_PROFILE_ID);
    const tree = render(store);

    expect(store.get(defaultStartCwdAtom)).toBe('/On this iPhone/Demo');
    expect(store.get(localAgentPresenceAtom)).toEqual({
      status: { label: 'Qwen3 1.7B Q4_K_M · loads when you send', kind: 'ready' },
      readiness: null,
      defaultWorkspacePath: '/On this iPhone/Demo',
    });

    act(() => mockRuntime.change({ downloaded: false }));
    expect(store.get(localAgentPresenceAtom)?.readiness).toEqual({
      reason: 'Download Qwen3 1.7B Q4_K_M to start a conversation.',
      action: 'download-model',
    });
    expect(store.get(localAgentPresenceAtom)?.status.kind).toBe('attention');

    act(() => setActive(store, null));
    expect(store.get(localAgentPresenceAtom)).toBeNull();
    act(() => mockRuntime.change({ downloaded: true }));
    act(() => tree.unmount());
  });

  it('keeps the remembered workspace on the one it named, and repairs it once that one is gone', () => {
    const a = { id: '3C1B0000-0000-4000-8000-000000000001', name: 'app', isRepository: true };
    const b = { id: '8F2A0000-0000-4000-8000-000000000002', name: 'app', isRepository: true };
    const other = { id: 'C0DE0000-0000-4000-8000-000000000003', name: 'other', isRepository: true };
    const demo = { id: 'ws-one', name: 'Demo', isRepository: true };
    act(() => mockRuntime().change({ workspaces: [a, b, other] }));
    const store = storeWith(LOCAL_PROFILE_ID);
    const chosen = localWorkspacePaths([a, b, other]).get(b.id)!;
    store.set(defaultStartCwdAtom, chosen);
    const tree = render(store);
    const resolved = (workspaces: (typeof a)[]) =>
      localWorkspaceIdForPath(workspaces, store.get(defaultStartCwdAtom));

    // Deleting B's namesake leaves the remembered path naming B, as thread/start will read it.
    act(() => mockRuntime().change({ workspaces: [b, other] }));
    expect(resolved([b, other])).toBe(b.id);
    expect(store.get(localAgentPresenceAtom)?.readiness).toBeNull();

    // Deleting B itself moves the default to the workspace new chats fall back to.
    act(() => mockRuntime().change({ workspaces: [other], preferredWorkspaceId: other.id }));
    expect(store.get(defaultStartCwdAtom)).toBe('/On this iPhone/other');
    expect(store.get(localAgentPresenceAtom)).toMatchObject({
      readiness: null,
      defaultWorkspacePath: '/On this iPhone/other',
    });

    // With nothing to fall back to, it is cleared and the drawer asks for a workspace, exactly
    // when thread/start would refuse to guess one.
    act(() => mockRuntime().change({ workspaces: [a, b], preferredWorkspaceId: other.id }));
    expect(store.get(defaultStartCwdAtom)).toBeNull();
    expect(store.get(localAgentPresenceAtom)?.readiness).toEqual({
      reason: 'Choose or clone a workspace for the agent to work in.',
      action: 'choose-workspace',
    });
    act(() => tree.unmount());
    act(() => mockRuntime().change({ workspaces: [demo], preferredWorkspaceId: null }));
  });

  it('publishes the repaired workspace and readiness together before a React effect can catch up', () => {
    const selected = { id: 'selected', name: 'Selected', isRepository: true };
    const remaining = { id: 'remaining', name: 'Remaining', isRepository: true };
    act(() =>
      mockRuntime().change({
        workspaces: [selected, remaining],
        preferredWorkspaceId: selected.id,
        downloaded: true,
      }),
    );
    const store = storeWith(LOCAL_PROFILE_ID);
    store.set(defaultStartCwdAtom, '/On this iPhone/Selected');
    const tree = render(store);
    try {
      act(() => {
        mockRuntime().change({ workspaces: [remaining], preferredWorkspaceId: null });
        expect(store.get(defaultStartCwdAtom)).toBe('/On this iPhone/Remaining');
        expect(store.get(localAgentPresenceAtom)).toMatchObject({
          readiness: null,
          defaultWorkspacePath: '/On this iPhone/Remaining',
          status: { kind: 'ready' },
        });
        mockRuntime().change({});
        expect(store.get(localAgentPresenceAtom)?.readiness).toBeNull();
      });
    } finally {
      act(() => tree.unmount());
      act(() =>
        mockRuntime().change({
          workspaces: [{ id: 'ws-one', name: 'Demo', isRepository: true }],
          preferredWorkspaceId: null,
        }),
      );
    }
  });

  it('never repairs a desktop default into an on-device path when switching back to a desktop', () => {
    const store = storeWith(LOCAL_PROFILE_ID);
    const updateSettings = (patch: Record<string, unknown>) => {
      const snapshot = store.get(appStateSnapshotAtom);
      store.set(appStateSnapshotAtom, {
        ...snapshot,
        data: { ...snapshot.data, settings: { ...snapshot.data.settings, ...patch } },
      });
    };
    updateSettings({ defaultStartCwd: '/Users/ada/repo' });
    const tree = render(store);
    expect(store.get(appStateSnapshotAtom).data.settings.localDefaultStartCwd).toBe(
      '/On this iPhone/Demo',
    );

    // The shared new-chat atom switches to the desktop value while the runtime host is mounted.
    act(() => setActive(store, 'bridge-1'));
    expect(store.get(defaultStartCwdAtom)).toBe('/Users/ada/repo');
    expect(store.get(appStateSnapshotAtom).data.settings).toMatchObject({
      defaultStartCwd: '/Users/ada/repo',
      localDefaultStartCwd: '/On this iPhone/Demo',
    });

    // Changing the desktop default afterwards is not touched by any lingering local repair.
    act(() => store.set(defaultStartCwdAtom, '/Users/ada/other'));
    act(() =>
      mockRuntime().change({ workspaces: [{ id: 'ws-one', name: 'Demo', isRepository: true }] }),
    );
    expect(store.get(appStateSnapshotAtom).data.settings.defaultStartCwd).toBe('/Users/ada/other');
    act(() => tree.unmount());
  });

  it('records the first local chat for good, so deleting every chat never restarts setup', () => {
    const store = storeWith(LOCAL_PROFILE_ID);
    const tree = render(store);
    expect(store.get(localSetupCompletedAtom)).toBe(false);

    // An opened but empty chat is not a started one.
    act(() => mockRuntime().change({ threads: [{ messages: [] }] }));
    expect(store.get(localSetupCompletedAtom)).toBe(false);
    act(() => mockRuntime().change({ threads: [{ messages: [] }, { messages: ['hello'] }] }));
    expect(store.get(localSetupCompletedAtom)).toBe(true);

    // Deleted (or unrestorable) chats leave the thread list; completion stays recorded.
    act(() => mockRuntime().change({ threads: [] }));
    expect(store.get(localSetupCompletedAtom)).toBe(true);
    act(() => tree.unmount());
  });

  it('never covers onboarding with local runtime pages', () => {
    const store = storeWith(LOCAL_PROFILE_ID);
    act(() => router.replace('/onboarding'));
    const tree = render(store);
    expect((tree as unknown as { toJSON: () => unknown }).toJSON()).toBeNull();
    expect(store.get(localRuntimeAtom)).toBeNull();
    act(() => tree.unmount());
  });

  it('owns no runtime when no profile is open or where unsupported', () => {
    const store = storeWith(null);
    act(() => router.replace('/on-device/models'));
    const tree = render(store);
    expect(store.get(localRuntimeAtom)).toBeNull();
    expect((tree as unknown as { toJSON: () => unknown }).toJSON()).toBeNull();
    act(() => tree.unmount());

    const unsupported = storeWith(LOCAL_PROFILE_ID, false);
    const hidden = render(unsupported);
    expect(unsupported.get(localTransportAtom)).toBeNull();
    expect((hidden as unknown as { toJSON: () => unknown }).toJSON()).toBeNull();
    act(() => hidden.unmount());
  });

  it('imports drafts from older builds before any local chat can open, and opens even if it fails', async () => {
    let finish!: (error?: Error) => void;
    jest.mocked(importLegacyLocalDrafts).mockImplementation(
      () =>
        new Promise<void>((resolve, reject) => {
          finish = (error) => (error ? reject(error) : resolve());
        }),
    );
    act(() => mockRuntime().change({ legacy: new Map([['thread-1', 'old text']]) }));
    const store = storeWith(LOCAL_PROFILE_ID);
    const tree = render(store);
    expect(importLegacyLocalDrafts).toHaveBeenCalledTimes(1);
    // No transport means ProfileRouteBoundary keeps chats (and their composers) unmounted.
    expect(store.get(localTransportAtom)).toBeNull();
    await act(async () => finish());
    expect(store.get(localTransportAtom)?.isConnected).toBe(true);
    act(() => tree.unmount());

    const failing = storeWith(LOCAL_PROFILE_ID);
    const second = render(failing);
    await act(async () => finish(new Error('Disk full')));
    expect(failing.get(localTransportAtom)?.isConnected).toBe(true);
    expect(mockRuntime().report).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('kept on this iPhone') }),
    );
    act(() => second.unmount());
    act(() => mockRuntime().change({ legacy: new Map() }));
  });

  it('announces each runtime issue to VoiceOver once', () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    const issue = { id: 'persistence:preferences', message: 'Local settings could not be saved.' };
    act(() => mockRuntime().change({ issues: [issue] }));
    const tree = render(storeWith(LOCAL_PROFILE_ID));
    act(() => mockRuntime().change({ issues: [issue] }));
    expect(announce.mock.calls).toEqual([['On this iPhone: Local settings could not be saved.']]);
    act(() => mockRuntime().change({ issues: [] }));
    act(() => mockRuntime().change({ issues: [issue] }));
    expect(announce).toHaveBeenCalledTimes(2);
    act(() => tree.unmount());
    act(() => mockRuntime().change({ issues: [] }));
    announce.mockRestore();
  });
});

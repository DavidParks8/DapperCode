import { atom } from 'jotai';
import { AppState, Platform } from 'react-native';

import { HostBridgeApiClient } from '@bridge/client/client';
import { MOBILE_BRIDGE_CLIENT_NAME, MOBILE_BRIDGE_CLIENT_TYPE } from '@bridge/ws/types';
import { HostBridgeWsClient } from '@bridge/ws/ws';
import { isUserPresentAppState, supportsNativePushPresence } from '@shell/session/appVisibility';
import { detectLocalProfileSupport } from '@shell/runtime/localProfileSupport';
import { getActiveBridgeProfile, type BridgeProfile } from '@shell/state/bridgeProfiles';
import {
  isLocalProfile,
  LOCAL_PROFILE,
  LOCAL_PROFILE_ID,
  type ShellProfile,
} from '@shell/state/localProfile';
import { localTransportAtom } from '@shell/state/local/atoms';
import { env } from '@shared/config';
import { bridgeProfilesAtom, bridgeProfileStoreAtom } from '@shell/state/appState/atoms';

const localProfileSupportOverrideAtom = atom<boolean | null>(null);
let detectedLocalProfileSupport: boolean | null = null;

/**
 * Whether the built-in "On this iPhone" profile can open in this build. Writing installs an
 * override, which is the injection seam used by tests.
 */
export const localProfileAvailableAtom = atom(
  (get) =>
    get(localProfileSupportOverrideAtom) ??
    (detectedLocalProfileSupport ??= detectLocalProfileSupport()),
  (_get, set, available: boolean | null) => {
    set(localProfileSupportOverrideAtom, available);
  },
);

/** Every profile the shell can open, bridge profiles first. */
export const shellProfilesAtom = atom<ShellProfile[]>((get) => [
  ...get(bridgeProfilesAtom),
  ...(get(localProfileAvailableAtom) ? [LOCAL_PROFILE] : []),
]);

/**
 * The open profile: a saved bridge profile or the built-in local profile. A persisted local
 * selection resolves to `null` where the local agent is unsupported (Android, web, old builds).
 */
export const activeProfileAtom = atom<ShellProfile | null>((get) => {
  const store = get(bridgeProfileStoreAtom);
  if (store.activeProfileId === LOCAL_PROFILE_ID) {
    return get(localProfileAvailableAtom) ? LOCAL_PROFILE : null;
  }
  return getActiveBridgeProfile(store);
});

export const activeProfileIdAtom = atom((get) => get(activeProfileAtom)?.id ?? null);

export const activeProfileIsLocalAtom = atom((get) => isLocalProfile(get(activeProfileAtom)));

/** The active profile when it is a bridge connection; `null` while the local profile is open. */
export const activeBridgeProfileAtom = atom((get) =>
  getActiveBridgeProfile(get(bridgeProfileStoreAtom)),
);

/** Client-side affordances that depend on the kind of profile rather than on the wire protocol. */
export interface ActiveProfileFeatures {
  /** Attachments are uploaded over the bridge's HTTP endpoint. */
  attachments: boolean;
  pushNotifications: boolean;
  /** Bridge URL/token editing, reconnect, and pairing. */
  connectionSettings: boolean;
  /** Cloning from the workspace picker (`bridge/git/clone`). */
  gitClone: boolean;
  /** The desktop preview browser, which proxies through the bridge host. */
  browserPreview: boolean;
  /** Continuing a failed turn in place (`bridge/turn/retry`) instead of resending it. */
  turnRetry: boolean;
  /**
   * Models are downloaded and loaded on this device and managed in Settings, so the model picker
   * lists downloaded models and links there instead of offering an agent-side default.
   */
  modelLibrary: boolean;
  /**
   * Workspaces are a flat, app-managed list rather than host folders: the picker creates, renames,
   * and deletes them, clones go into a new workspace over HTTPS, and clone progress can be read
   * and cancelled. Uses the workspace host extensions in `features/workspace/api/protocol.ts`.
   */
  managedWorkspaces: boolean;
  /** The Files browser and editor (`workspace/files/*`). */
  workspaceFiles: boolean;
  /** Fetch and fast-forward pull on the Git screen. */
  gitSync: boolean;
  /** Discarding unstaged changes per file or for the whole working tree. */
  gitDiscard: boolean;
  /** Creating (and switching to) a branch on the Git screen. */
  gitBranchCreate: boolean;
  /** Initializing Git in a workspace that has none. */
  gitInit: boolean;
}

export const activeProfileFeaturesAtom = atom<ActiveProfileFeatures>((get) => {
  const local = get(activeProfileIsLocalAtom);
  return {
    attachments: !local,
    pushNotifications: !local,
    connectionSettings: !local,
    gitClone: true,
    browserPreview: !local,
    modelLibrary: local,
    turnRetry: local,
    managedWorkspaces: local,
    workspaceFiles: local,
    gitSync: local,
    gitDiscard: local,
    gitBranchCreate: local,
    gitInit: local,
  };
});

export const bridgeUrlAtom = atom((get) => get(activeBridgeProfileAtom)?.bridgeUrl ?? null);

export const bridgeTokenAtom = atom((get) => get(activeBridgeProfileAtom)?.bridgeToken ?? null);
export const bridgeWorkspaceIdAtom = atom(
  (get) => get(activeBridgeProfileAtom)?.workspaceId ?? null,
);

const wsClientOverrideAtom = atom<HostBridgeWsClient | null>(null);
const apiClientOverrideAtom = atom<HostBridgeApiClient | null>(null);

export interface ProfileClientEntry {
  profile: ShellProfile;
  ws: HostBridgeWsClient;
  api: HostBridgeApiClient;
}

const bridgeClientCache = new WeakMap<
  BridgeProfile,
  { ws: HostBridgeWsClient; api: HostBridgeApiClient }
>();
const localApiCache = new WeakMap<HostBridgeWsClient, HostBridgeApiClient>();

function getOrCreateBridgeClientPair(profile: BridgeProfile): {
  ws: HostBridgeWsClient;
  api: HostBridgeApiClient;
} {
  const cached = bridgeClientCache.get(profile);
  if (cached) {
    return cached;
  }
  const supportsPushPresence = supportsNativePushPresence(Platform.OS);
  const authToken = profile.bridgeToken ?? env.hostBridgeToken;
  const ws = new HostBridgeWsClient(profile.bridgeUrl, {
    authToken,
    workspaceId: profile.workspaceId ?? null,
    clientType: supportsPushPresence ? MOBILE_BRIDGE_CLIENT_TYPE : Platform.OS,
    clientName: MOBILE_BRIDGE_CLIENT_NAME,
    getClientForeground: supportsPushPresence
      ? () => isUserPresentAppState(AppState.currentState)
      : undefined,
    allowQueryTokenAuth: env.allowWsQueryTokenAuth,
  });
  const api = new HostBridgeApiClient({
    ws,
    bridgeUrl: profile.bridgeUrl,
    authToken,
    profileId: profile.id,
  });
  const pair = { ws, api };
  bridgeClientCache.set(profile, pair);
  return pair;
}

function getOrCreateLocalApiClient(ws: HostBridgeWsClient): HostBridgeApiClient {
  const cached = localApiCache.get(ws);
  if (cached) {
    return cached;
  }
  // Local models download and load while the app runs, so the list is always read fresh. The
  // local runtime stores the whole conversation, so its snapshots replace cached transcripts.
  const api = new HostBridgeApiClient({
    ws,
    bridgeUrl: undefined,
    authToken: null,
    profileId: LOCAL_PROFILE_ID,
    modelListCacheTtlMs: 0,
    authoritativeHistory: true,
  });
  localApiCache.set(ws, api);
  return api;
}

/** Persistent WS/API client pairs for every saved bridge profile, keyed by profile identity. */
export const bridgeClientEntriesAtom = atom<ProfileClientEntry[]>((get) => {
  const profiles = get(bridgeProfilesAtom);
  const activeId = get(activeProfileIdAtom);
  const wsOverride = get(wsClientOverrideAtom);
  const apiOverride = get(apiClientOverrideAtom);
  return profiles.map((profile) => {
    if (profile.id === activeId && (wsOverride || apiOverride)) {
      if (wsOverride && apiOverride) {
        return { profile, ws: wsOverride, api: apiOverride };
      }
      const pair = getOrCreateBridgeClientPair(profile);
      const ws = wsOverride ?? pair.ws;
      const api =
        apiOverride ??
        (wsOverride
          ? new HostBridgeApiClient({
              ws,
              bridgeUrl: profile.bridgeUrl,
              authToken: profile.bridgeToken ?? env.hostBridgeToken,
              profileId: profile.id,
            })
          : pair.api);
      return { profile, ws, api };
    }
    return { profile, ...getOrCreateBridgeClientPair(profile) };
  });
});

/** Client pair for the built-in local agent when its runtime host has published a transport. */
export const localClientEntryAtom = atom<ProfileClientEntry | null>((get) => {
  if (!get(localProfileAvailableAtom)) {
    return null;
  }
  const activeIsLocal = get(activeProfileIsLocalAtom);
  const wsOverride = activeIsLocal ? get(wsClientOverrideAtom) : null;
  const apiOverride = activeIsLocal ? get(apiClientOverrideAtom) : null;
  const ws = wsOverride ?? get(localTransportAtom);
  if (!ws) {
    return null;
  }
  const api = apiOverride ?? getOrCreateLocalApiClient(ws);
  return { profile: LOCAL_PROFILE, ws, api };
});

/** Every ready profile client pair (all paired bridges + On this iPhone), for unified surfaces. */
export const allProfileClientsAtom = atom<ProfileClientEntry[]>((get) => {
  const bridges = get(bridgeClientEntriesAtom);
  const local = get(localClientEntryAtom);
  return local ? [...bridges, local] : bridges;
});

/**
 * The clients are derived from the active profile's persistent entry. Writing to these atoms
 * installs an override, which is the injection seam used by tests.
 */
export const wsClientAtom = atom(
  (get) => {
    const override = get(wsClientOverrideAtom);
    if (override) {
      return override;
    }
    if (get(activeProfileIsLocalAtom)) {
      return get(localTransportAtom);
    }
    const activeBridge = get(activeBridgeProfileAtom);
    if (!activeBridge) {
      return null;
    }
    return getOrCreateBridgeClientPair(activeBridge).ws;
  },
  (_get, set, client: HostBridgeWsClient | null) => {
    set(wsClientOverrideAtom, client);
  },
);

export const apiClientAtom = atom(
  (get) => {
    const override = get(apiClientOverrideAtom);
    if (override) {
      return override;
    }
    const wsOverride = get(wsClientOverrideAtom);
    if (wsOverride) {
      const local = get(activeProfileIsLocalAtom);
      return new HostBridgeApiClient({
        ws: wsOverride,
        bridgeUrl: get(bridgeUrlAtom) ?? undefined,
        authToken: local ? null : (get(bridgeTokenAtom) ?? env.hostBridgeToken),
        profileId: get(activeProfileIdAtom),
        ...(local ? { modelListCacheTtlMs: 0, authoritativeHistory: true } : {}),
      });
    }
    if (get(activeProfileIsLocalAtom)) {
      const transport = get(localTransportAtom);
      return transport ? getOrCreateLocalApiClient(transport) : null;
    }
    const activeBridge = get(activeBridgeProfileAtom);
    if (!activeBridge) {
      return null;
    }
    return getOrCreateBridgeClientPair(activeBridge).api;
  },
  (_get, set, client: HostBridgeApiClient | null) => {
    set(apiClientOverrideAtom, client);
  },
);

/** Live WebSocket connection status per bridge profile id. */
export const bridgeConnectedByProfileAtom = atom<Record<string, boolean>>({});

/** Connection status published by the active WebSocket client. */
export const bridgeConnectedAtom = atom(false);

/** True while the active profile, clients, and profile-scoped caches are changing together. */
export const bridgeProfileTransitioningAtom = atom(false);

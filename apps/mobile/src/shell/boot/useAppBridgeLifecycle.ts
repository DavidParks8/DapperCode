import { useAtomValue, useStore } from 'jotai';
import { usePathname } from 'expo-router';
import { useEffect, useRef } from 'react';
import { Platform } from 'react-native';

import {
  createEmptyChatSnapshotCache,
  getChatSnapshotCacheGeneration,
  saveChatSnapshotCache,
  updateChatSnapshotCache,
} from '@shell/session/chatSnapshotCache';
import {
  bindChatSnapshotBackgroundFlush,
  createChatSnapshotPersistScheduler,
} from '@shell/boot/chatSnapshotPersistLifecycle';
import { bindPushForegroundPresence } from '@shell/push/presence';
import { supportsNativePushPresence } from '@shell/session/appVisibility';
import { bindAppWebSocketLifecycle } from '@shell/session/webSocketLifecycle';
import { syncPushRegistration } from '@shell/push/controller';
import { appStateLoadedAtom } from '@shell/state/appState/atoms';
import {
  activeChatAtom,
  chatSnapshotCacheAtom,
  interruptedChatCreationAtom,
  selectedChatIdAtom,
} from '@shell/state/chat/atoms';
import { isPendingChatId } from '@shell/session/interruptedChatCreation';
import {
  activeProfileIdAtom,
  activeProfileIsLocalAtom,
  apiClientAtom,
  bridgeClientEntriesAtom,
  bridgeConnectedAtom,
  bridgeConnectedByProfileAtom,
  wsClientAtom,
} from '@shell/state/bridge/atoms';
import {
  BRIDGE_CAPABILITIES_TTL_MS,
  revalidateBridgeCapabilitiesAtom,
} from '@shell/state/bridge/capabilities';
import { bindBridgeCapabilitiesRevalidation } from '@shell/state/bridge/capabilitiesLifecycle';
import {
  approvalPolicySyncRevisionAtom,
  toApprovalPolicyForMode,
} from '@shell/state/approvalPolicy';
import { approvalModeAtom } from '@shell/state/appState/settings';
import {
  revalidateWorkspacePickerResourcesAtom,
  WORKSPACE_RESOURCES_TTL_MS,
} from '../../features/workspace/state/workspaceActions';
import { bindWorkspaceResourcesRevalidation } from '../../features/workspace/state/workspaceLifecycle';
import {
  APP_PREFETCH_CHAT_LIMIT,
  APP_PREFETCH_DELAY_MS,
  CHAT_SNAPSHOT_PERSIST_DELAY_MS,
} from '@shell/boot/appConstants';

export function useAppBridgeLifecycle(): void {
  const store = useStore();
  const ws = useAtomValue(wsClientAtom);
  const api = useAtomValue(apiClientAtom);
  const bridgeEntries = useAtomValue(bridgeClientEntriesAtom);
  const pathname = usePathname();
  const isOnboarding = pathname === '/onboarding' || pathname.endsWith('/connection');
  const isWorkspacePicker = pathname.endsWith('/workspace-picker');
  const activeProfileId = useAtomValue(activeProfileIdAtom);
  // The local profile has no socket, push registration, or presence; its runtime host owns it.
  const localProfile = useAtomValue(activeProfileIsLocalAtom);
  const settingsLoaded = useAtomValue(appStateLoadedAtom);
  const selectedChatId = useAtomValue(selectedChatIdAtom);
  const activeChat = useAtomValue(activeChatAtom);
  const chatSnapshotCache = useAtomValue(chatSnapshotCacheAtom);
  const persistSchedulerRef = useRef<ReturnType<typeof createChatSnapshotPersistScheduler> | null>(
    null,
  );
  if (!persistSchedulerRef.current) {
    persistSchedulerRef.current = createChatSnapshotPersistScheduler();
  }
  const persistScheduler = persistSchedulerRef.current;

  // Keep every paired bridge connected (even while viewing an on-device chat or another bridge) so
  // the unified drawer stays live and switching back is instant.
  useEffect(() => {
    const cleanups: Array<() => void> = [];
    const initial: Record<string, boolean> = {};
    for (const entry of bridgeEntries) {
      initial[entry.profile.id] = entry.ws.isConnected;
      if (supportsNativePushPresence(Platform.OS)) {
        cleanups.push(bindPushForegroundPresence(entry.ws));
      }
      cleanups.push(bindAppWebSocketLifecycle(entry.ws));
      cleanups.push(
        entry.ws.onStatus((connected) => {
          store.set(bridgeConnectedByProfileAtom, (current) =>
            current[entry.profile.id] === connected
              ? current
              : { ...current, [entry.profile.id]: connected },
          );
        }),
      );
    }
    store.set(bridgeConnectedByProfileAtom, initial);
    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [bridgeEntries, store]);

  // Sync approval policy across every paired bridge plus the local runtime when active.
  useEffect(() => {
    if (!settingsLoaded || isOnboarding) {
      return;
    }
    const targets = [
      ...bridgeEntries.map((entry) => ({
        profileId: entry.profile.id,
        api: entry.api,
        ws: entry.ws,
      })),
      ...(localProfile && api && ws && activeProfileId
        ? [{ profileId: activeProfileId, api, ws }]
        : []),
    ];
    if (targets.length === 0) {
      return;
    }

    const cleanups = targets.map((target) => {
      let cancelled = false;
      let inFlight = false;
      let rerun = false;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;
      let retryDelay = 1000;

      const attempt = () => {
        if (cancelled || !target.ws.isConnected) {
          return;
        }
        if (inFlight) {
          rerun = true;
          return;
        }
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        inFlight = true;
        const attemptedMode = store.get(approvalModeAtom);
        void target.api
          .setApprovalPolicy(toApprovalPolicyForMode(attemptedMode))
          .then(() => {
            retryDelay = 1000;
          })
          .catch(() => {
            if (!cancelled) {
              retryTimer = setTimeout(attempt, retryDelay);
              retryDelay = Math.min(retryDelay * 2, 30_000);
            }
          })
          .finally(() => {
            inFlight = false;
            const modeChanged = store.get(approvalModeAtom) !== attemptedMode;
            if (!cancelled && target.ws.isConnected && (rerun || modeChanged)) {
              rerun = false;
              if (retryTimer) {
                clearTimeout(retryTimer);
                retryTimer = null;
              }
              void Promise.resolve().then(attempt);
            }
          });
      };

      const unsubscribePolicySyncRequests = store.sub(approvalPolicySyncRevisionAtom, attempt);
      if (target.ws.isConnected) {
        attempt();
      }
      const unsubscribe = target.ws.onStatus((connected) => {
        if (connected) {
          attempt();
        }
      });
      return () => {
        cancelled = true;
        unsubscribe();
        unsubscribePolicySyncRequests();
        if (retryTimer) {
          clearTimeout(retryTimer);
        }
      };
    });

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [activeProfileId, api, bridgeEntries, isOnboarding, localProfile, settingsLoaded, store, ws]);

  // Revalidate capabilities for every paired bridge plus the active local transport.
  useEffect(() => {
    const cleanups: Array<() => void> = [];
    for (const entry of bridgeEntries) {
      cleanups.push(
        bindBridgeCapabilitiesRevalidation(entry.ws, () => {
          void store.set(revalidateBridgeCapabilitiesAtom, {
            profileId: entry.profile.id,
            ttlMs: BRIDGE_CAPABILITIES_TTL_MS,
          });
        }),
      );
    }
    if (localProfile && api && ws && activeProfileId) {
      cleanups.push(
        bindBridgeCapabilitiesRevalidation(ws, () => {
          void store.set(revalidateBridgeCapabilitiesAtom, {
            profileId: activeProfileId,
            ttlMs: BRIDGE_CAPABILITIES_TTL_MS,
          });
        }),
      );
    }
    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [activeProfileId, api, bridgeEntries, localProfile, store, ws]);

  useEffect(() => {
    if (!api || !ws || !activeProfileId || !isWorkspacePicker) {
      return;
    }
    return bindWorkspaceResourcesRevalidation(ws, () => {
      void store.set(revalidateWorkspacePickerResourcesAtom, {
        ttlMs: WORKSPACE_RESOURCES_TTL_MS,
      });
    });
  }, [activeProfileId, api, isWorkspacePicker, store, ws]);

  useEffect(() => {
    if (!ws) {
      store.set(bridgeConnectedAtom, false);
      return;
    }

    store.set(bridgeConnectedAtom, ws.isConnected);
    return ws.onStatus((connected) => {
      store.set(bridgeConnectedAtom, connected);
    });
  }, [store, ws]);

  // Sync push registration for every paired bridge profile (local has no push).
  useEffect(() => {
    if (isOnboarding || bridgeEntries.length === 0) {
      return;
    }
    const cleanups = bridgeEntries.map((entry) => {
      let cancelled = false;
      let inFlight = false;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;
      let retryDelay = 1000;
      const attempt = () => {
        if (cancelled || inFlight || !entry.ws.isConnected) {
          return;
        }
        inFlight = true;
        void syncPushRegistration(entry.api, store, entry.profile.id)
          .then(() => {
            retryDelay = 1000;
          })
          .catch(() => {
            if (!cancelled) {
              retryTimer = setTimeout(attempt, retryDelay);
              retryDelay = Math.min(retryDelay * 2, 30_000);
            }
          })
          .finally(() => {
            inFlight = false;
          });
      };
      if (entry.ws.isConnected) {
        attempt();
      }
      const unsubscribe = entry.ws.onStatus((connected) => {
        if (connected) {
          attempt();
        }
      });
      return () => {
        cancelled = true;
        unsubscribe();
        if (retryTimer) {
          clearTimeout(retryTimer);
        }
      };
    });
    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [bridgeEntries, isOnboarding, store]);

  useEffect(() => {
    if (!api || !ws || isOnboarding) {
      return;
    }

    let cancelled = false;
    let prefetchTimer: ReturnType<typeof setTimeout> | null = null;

    const runPrefetch = () => {
      if (cancelled) {
        return;
      }
      void api.primeChats({ limit: APP_PREFETCH_CHAT_LIMIT }).catch(() => {});
    };

    const schedulePrefetch = () => {
      if (prefetchTimer) {
        return;
      }

      prefetchTimer = setTimeout(() => {
        prefetchTimer = null;
        runPrefetch();
      }, APP_PREFETCH_DELAY_MS);
    };

    schedulePrefetch();
    const unsubscribeStatus = ws.onStatus((connected) => {
      if (connected) {
        schedulePrefetch();
      }
    });

    return () => {
      cancelled = true;
      if (prefetchTimer) {
        clearTimeout(prefetchTimer);
        prefetchTimer = null;
      }
      unsubscribeStatus();
    };
  }, [api, isOnboarding, ws]);

  useEffect(() => {
    if (!api || !chatSnapshotCache || chatSnapshotCache.profileId !== activeProfileId) {
      return;
    }
    for (const entry of chatSnapshotCache.entries) {
      if (!isPendingChatId(entry.chat.id)) {
        api.rememberChat(entry.chat);
      }
    }
  }, [activeProfileId, api, chatSnapshotCache]);

  // Declared before the debounce-scheduling effect below so its cleanup runs
  // first on unmount (React runs effect cleanups in declaration order): the
  // newest pending snapshot is flushed to disk before the debounce effect's
  // own cleanup (which only cancels, to let a fresher reschedule replace it)
  // gets a chance to run. This is what guarantees the last transcript update
  // before backgrounding/unmount is never silently dropped.
  useEffect(() => {
    return bindChatSnapshotBackgroundFlush(persistScheduler);
  }, [persistScheduler]);

  // Only the hydration transition (undefined -> resolved) may gate persistence. Depending on the
  // cache value itself would re-run this effect for the write it just made and reschedule the
  // debounce forever.
  const chatSnapshotCacheHydrated = chatSnapshotCache !== undefined;

  useEffect(() => {
    if (!activeProfileId || !settingsLoaded || !chatSnapshotCacheHydrated) {
      return;
    }

    const generation = getChatSnapshotCacheGeneration(activeProfileId);
    persistScheduler.schedule(() => {
      // The pending snapshot is the durable operation identity. Do not replace it with an
      // optimistic real-chat handoff until create+send is acknowledged or explicitly abandoned.
      if (store.get(interruptedChatCreationAtom)) {
        return;
      }
      const previous = store.get(chatSnapshotCacheAtom);
      const base =
        previous?.profileId === activeProfileId
          ? previous
          : createEmptyChatSnapshotCache(activeProfileId);
      const next = updateChatSnapshotCache(base, selectedChatId, activeChat);
      void saveChatSnapshotCache(next, generation).catch(() => {});
      store.set(chatSnapshotCacheAtom, next);
    }, CHAT_SNAPSHOT_PERSIST_DELAY_MS);

    // A dependency change re-runs this effect immediately with the fresher
    // selectedChatId/activeChat, so canceling here (rather than flushing) is
    // safe: the reschedule above replaces the canceled write in the same
    // synchronous pass. Only the background/unmount flush above needs to
    // guarantee execution.
    return () => {
      persistScheduler.cancel();
    };
  }, [
    activeProfileId,
    activeChat,
    chatSnapshotCacheHydrated,
    persistScheduler,
    selectedChatId,
    settingsLoaded,
    store,
  ]);
}

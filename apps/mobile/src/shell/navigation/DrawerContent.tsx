import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { Alert, AppState, Keyboard } from 'react-native';
import type { ChatSummary } from '@bridge/types/types';
import { useAccessibilityAnnouncement } from '@shared/accessibility';
import { confirmAction } from '@shared/ui/confirm';
import { feedback } from '@shared/feedback';
import { confirmSessionDeletionAtom } from '@shell/state/appState/settings';
import {
  activeProfileIdAtom,
  allProfileClientsAtom,
  type ProfileClientEntry,
} from '@shell/state/bridge/atoms';
import { revalidateBridgeCapabilitiesAtom } from '@shell/state/bridge/capabilities';
import { selectedChatIdAtom } from '@shell/state/chat/atoms';
import {
  createDrawerContentAtoms,
  type DrawerContentAtoms,
} from '@shell/state/drawer/contentAtoms';
import {
  navigateAtom,
  openBridgeConnectionAtom,
  selectChatAtom,
  startNewChatAtom,
} from '@shell/navigation/actions';
import {
  buildBulkDeletionPlan,
  buildChatDeletionFamily,
  deleteChatFamilies,
  deleteChatFamily,
  restoreChatFamilies,
  type ChatDeletionFamily,
} from '@shell/navigation/chatDeletion';
import { drawerSessionKey, parseDrawerSessionKey } from '@shell/navigation/drawerAttention';
import type { DrawerContentProps, DrawerScreen } from '@shell/navigation/drawerContentTypes';
import { DrawerContentView } from '@shell/navigation/DrawerContentView';
import {
  DrawerContentAtomsContext,
  useDrawerContentAtoms,
} from '@shell/navigation/drawerContentViewContext';
import { describeBulkDeleteFailure, describeBulkDeletion } from '@shell/navigation/drawerSelection';
import { useDrawerAttentionRequests } from '@shell/navigation/useDrawerAttentionRequests';
import { useDrawerChatLoading } from '@shell/navigation/useDrawerChatLoading';

const DRAWER_EVENT_REFRESH_DEBOUNCE_MS = 250;

interface ProfileSourceActions {
  entry: ProfileClientEntry;
  atoms: DrawerContentAtoms;
  loadChats: (showRefresh?: boolean, forceRefresh?: boolean) => Promise<void>;
  removeChat: (chatId: string) => void;
  restoreChat: (chat: ChatSummary) => void;
  retryDeepChatList: () => Promise<void>;
  cancelChatListStream: () => void;
  resetPollTimer: (delay?: number, forceRefresh?: boolean) => void;
  refreshAttentionRequests: () => Promise<void>;
}

interface ProfileBulkDeletionPlan {
  profileId: string;
  source: ProfileSourceActions;
  families: ChatDeletionFamily[];
  affectedChatIds: Set<string>;
}

function buildUnifiedBulkDeletionPlans(
  selectedSessionKeys: ReadonlySet<string>,
  registry: ReadonlyMap<string, ProfileSourceActions>,
  readChats: (atoms: DrawerContentAtoms) => ChatSummary[],
): { plans: ProfileBulkDeletionPlan[]; linkedCount: number } {
  const onlyProfileId = registry.size === 1 ? (Array.from(registry.keys())[0] ?? '') : '';
  const selectedByProfile = new Map<string, Set<string>>();
  for (const key of selectedSessionKeys) {
    const { profileId, chatId } = parseDrawerSessionKey(key);
    const targetProfileId = profileId || onlyProfileId;
    if (!targetProfileId) {
      continue;
    }
    const ids = selectedByProfile.get(targetProfileId) ?? new Set<string>();
    ids.add(chatId);
    selectedByProfile.set(targetProfileId, ids);
  }

  const plans: ProfileBulkDeletionPlan[] = [];
  let linkedCount = 0;
  for (const [profileId, selectedIds] of selectedByProfile) {
    const source = registry.get(profileId);
    if (!source) {
      continue;
    }
    const { families, affectedChatIds } = buildBulkDeletionPlan(
      readChats(source.atoms),
      selectedIds,
    );
    if (families.length === 0) {
      continue;
    }
    for (const chatId of affectedChatIds) {
      if (!selectedIds.has(chatId)) {
        linkedCount += 1;
      }
    }
    plans.push({ profileId, source, families, affectedChatIds });
  }
  return { plans, linkedCount };
}

interface ProfileDrawerSourceProps {
  active: boolean;
  atoms: DrawerContentAtoms;
  entry: ProfileClientEntry;
  registryRef: React.RefObject<Map<string, ProfileSourceActions>>;
}

/**
 * Headless per-profile loader feeding the unified drawer. Reuses the existing chat-loading and
 * attention hooks unchanged for each paired bridge and for On this iPhone.
 */
const ProfileDrawerSource = memo(function ProfileDrawerSource({
  active,
  atoms,
  entry,
  registryRef,
}: ProfileDrawerSourceProps) {
  const priorityThreadIds = useAtomValue(atoms.priorityThreadIdsAtom);
  const revalidateCapabilities = useSetAtom(revalidateBridgeCapabilitiesAtom);
  const { refreshAttentionRequests } = useDrawerAttentionRequests(
    entry.api,
    entry.ws,
    active,
    atoms,
  );
  const {
    loadChats,
    removeChat,
    restoreChat,
    retryDeepChatListRef,
    cancelChatListStream,
    resetPollTimer,
  } = useDrawerChatLoading(entry.api, entry.ws, active, priorityThreadIds, entry.profile.id, atoms);

  useEffect(() => {
    void revalidateCapabilities({ profileId: entry.profile.id });
  }, [entry.api, entry.profile.id, revalidateCapabilities]);

  useLayoutEffect(() => {
    const registry = registryRef.current;
    const actions: ProfileSourceActions = {
      entry,
      atoms,
      loadChats,
      removeChat,
      restoreChat,
      retryDeepChatList: () => retryDeepChatListRef.current(),
      cancelChatListStream,
      resetPollTimer,
      refreshAttentionRequests,
    };
    registry.set(entry.profile.id, actions);
    return () => {
      if (registry.get(entry.profile.id) === actions) {
        registry.delete(entry.profile.id);
      }
    };
  }, [
    atoms,
    cancelChatListStream,
    entry,
    loadChats,
    refreshAttentionRequests,
    registryRef,
    removeChat,
    resetPollTimer,
    restoreChat,
    retryDeepChatListRef,
  ]);

  return null;
});

interface DrawerContentStateEffectsProps {
  active: boolean;
  refreshAttentionRequests: () => Promise<void>;
  resetPollTimer: (delay?: number, forceRefresh?: boolean) => void;
}

function DrawerContentStateEffects({
  active,
  refreshAttentionRequests,
  resetPollTimer,
}: DrawerContentStateEffectsProps) {
  const atoms = useDrawerContentAtoms();
  const chats = useAtomValue(atoms.chatsAtom);
  const folderOptions = useAtomValue(atoms.folderOptionsAtom);
  const searchAnnouncementMessage = useAtomValue(atoms.searchAnnouncementMessageAtom);
  const selectedFolderKey = useAtomValue(atoms.selectedFolderKeyAtom);
  const pruneSelectedChatIds = useSetAtom(atoms.pruneSelectedChatIdsAtom);
  const resetCollapsedLanes = useSetAtom(atoms.resetCollapsedLanesAtom);
  const resetSelection = useSetAtom(atoms.resetSelectionAtom);
  const setSelectedFolderKey = useSetAtom(atoms.selectedFolderKeyAtom);
  const [debouncedSearchAnnouncement, setDebouncedSearchAnnouncement] = useState<string | null>(
    null,
  );

  useEffect(() => {
    if (selectedFolderKey && !folderOptions.some((option) => option.key === selectedFolderKey)) {
      setSelectedFolderKey(null);
    }
  }, [folderOptions, selectedFolderKey, setSelectedFolderKey]);

  useEffect(() => {
    pruneSelectedChatIds();
  }, [chats, pruneSelectedChatIds]);

  useEffect(() => {
    if (!active) {
      resetSelection();
    }
  }, [active, resetSelection]);

  useEffect(() => {
    if (!active) {
      return;
    }
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        resetCollapsedLanes();
        resetPollTimer(DRAWER_EVENT_REFRESH_DEBOUNCE_MS, true);
        void refreshAttentionRequests();
      }
    });
    return () => {
      subscription.remove();
    };
  }, [active, refreshAttentionRequests, resetCollapsedLanes, resetPollTimer]);

  useEffect(() => {
    if (!searchAnnouncementMessage) {
      setDebouncedSearchAnnouncement(null);
      return;
    }
    const timeout = setTimeout(() => {
      setDebouncedSearchAnnouncement(searchAnnouncementMessage);
    }, 400);
    return () => clearTimeout(timeout);
  }, [searchAnnouncementMessage]);

  useAccessibilityAnnouncement(debouncedSearchAnnouncement);
  return null;
}

export const DrawerContent = memo(function DrawerContentComponent({
  active,
  onClose,
}: DrawerContentProps) {
  const entries = useAtomValue(allProfileClientsAtom);
  const store = useStore();
  const revalidateCapabilities = useSetAtom(revalidateBridgeCapabilitiesAtom);
  const onSelectChat = useSetAtom(selectChatAtom);
  const onNewChat = useSetAtom(startNewChatAtom);
  const onNavigate = useSetAtom(navigateAtom);
  const onOpenConnection = useSetAtom(openBridgeConnectionAtom);
  const sourceAtomsByProfileRef = useRef<Map<string, DrawerContentAtoms>>(new Map());
  const sourceRegistryRef = useRef<Map<string, ProfileSourceActions>>(new Map());

  const sourceBundles = useMemo(() => {
    const map = sourceAtomsByProfileRef.current;
    const activeIds = new Set(entries.map((entry) => entry.profile.id));
    for (const id of map.keys()) {
      if (!activeIds.has(id)) {
        map.delete(id);
      }
    }
    return entries.map((entry) => {
      let atoms = map.get(entry.profile.id);
      if (!atoms) {
        atoms = createDrawerContentAtoms({
          profileId: entry.profile.id,
          wsConnected: entry.ws.isConnected,
        });
        map.set(entry.profile.id, atoms);
      }
      return { profile: entry.profile, atoms };
    });
  }, [entries]);

  const unifiedAtomsRef = useRef<DrawerContentAtoms | null>(null);
  if (!unifiedAtomsRef.current) {
    unifiedAtomsRef.current = createDrawerContentAtoms({
      profileId: null,
      wsConnected: entries.every((entry) => entry.ws.isConnected),
      initialSourceBundles: sourceBundles,
    });
  }
  const contentAtoms = unifiedAtomsRef.current;

  useLayoutEffect(() => {
    store.set(contentAtoms.sourceBundlesAtom, sourceBundles);
  }, [contentAtoms, sourceBundles, store]);

  const cancelChatListStreams = useCallback(() => {
    for (const source of sourceRegistryRef.current.values()) {
      source.cancelChatListStream();
    }
  }, []);

  const refreshAttentionRequests = useCallback(async () => {
    await Promise.all(
      Array.from(sourceRegistryRef.current.values(), (source) => source.refreshAttentionRequests()),
    );
  }, []);

  const resetPollTimer = useCallback((delay?: number, forceRefresh?: boolean) => {
    for (const source of sourceRegistryRef.current.values()) {
      source.resetPollTimer(delay, forceRefresh);
    }
  }, []);

  const retryDeepChatListRef = useRef<() => Promise<void>>(async () => {
    await Promise.all(
      Array.from(sourceRegistryRef.current.values(), (source) => source.retryDeepChatList()),
    );
  });

  const handleOpenConnection = useCallback(() => {
    cancelChatListStreams();
    onOpenConnection();
  }, [cancelChatListStreams, onOpenConnection]);

  const refreshDrawer = useCallback(async () => {
    const sources = Array.from(sourceRegistryRef.current.values());
    await Promise.all(
      sources.flatMap((source) => [
        source.loadChats(true, true),
        source.refreshAttentionRequests(),
        revalidateCapabilities({ profileId: source.entry.profile.id, force: true }),
      ]),
    );
  }, [revalidateCapabilities]);

  const handleSelectChat = useCallback(
    (profileId: string, chatId: string) => {
      void feedback.selection();
      cancelChatListStreams();
      onClose?.();
      onSelectChat(profileId ? { profileId, chatId } : chatId);
    },
    [cancelChatListStreams, onClose, onSelectChat],
  );

  const handleNewChat = useCallback(() => {
    Keyboard.dismiss();
    cancelChatListStreams();
    onNewChat();
  }, [cancelChatListStreams, onNewChat]);

  /**
   * Removes the row before the owning host answers so the list feels immediate, and puts it back
   * when the agent refuses so the drawer never lies about what still exists.
   */
  const handleDeleteChat = useCallback(
    async (profileId: string, chatId: string): Promise<boolean> => {
      const source = sourceRegistryRef.current.get(profileId);
      if (!source) {
        return false;
      }
      const chats = store.get(source.atoms.chatsAtom);
      const family = buildChatDeletionFamily(chats, chatId);
      if (store.get(confirmSessionDeletionAtom)) {
        const chat = chats.find((entry) => entry.id === chatId);
        const descendantCount = family.chats.filter((entry) => entry.id !== chatId).length;
        const chatTitle = chat?.title?.trim();
        const deleteSubject = chatTitle ? `“${chatTitle}”` : 'This session';
        const descendantSuffix =
          descendantCount > 0
            ? ` and ${String(descendantCount)} linked sub-${descendantCount === 1 ? 'session' : 'sessions'}`
            : '';
        const confirmed = await confirmAction({
          title: 'Delete session?',
          message: `${deleteSubject}${descendantSuffix} will be removed from this agent’s history.`,
          confirmLabel: 'Delete',
          destructive: true,
        });
        if (!confirmed) {
          return false;
        }
      }
      void feedback.destructive();
      for (const affectedChatId of family.chatIds) {
        source.removeChat(affectedChatId);
      }
      const deletedChatIds = await deleteChatFamily(source.entry.api, family);
      if (!deletedChatIds) {
        restoreChatFamilies([family], source.restoreChat);
        Alert.alert(
          'Could not delete session',
          'The session was restored. Check the bridge connection and try again.',
        );
        return false;
      }
      const selectedChatId = store.get(selectedChatIdAtom);
      const activeProfileId = store.get(activeProfileIdAtom);
      if (selectedChatId && activeProfileId === profileId && family.chatIds.has(selectedChatId)) {
        onNewChat({ keepDrawerOpen: true });
      }
      return true;
    },
    [onNewChat, store],
  );

  const handleNavigate = useCallback(
    (screen: DrawerScreen) => {
      cancelChatListStreams();
      onNavigate(screen);
    },
    [cancelChatListStreams, onNavigate],
  );

  /**
   * Bulk sibling of `handleDeleteChat` across every profile in the unified drawer: one
   * confirmation for the whole selection, one optimistic removal pass, then per-profile deletes
   * routed to each session's owning host.
   */
  const handleDeleteSelectedChats = useCallback(async (): Promise<boolean> => {
    const selectedSessionKeys = store.get(contentAtoms.selectedChatIdsAtom);
    if (selectedSessionKeys.size === 0) {
      return false;
    }
    const { plans, linkedCount } = buildUnifiedBulkDeletionPlans(
      selectedSessionKeys,
      sourceRegistryRef.current,
      (atoms) => store.get(atoms.chatsAtom),
    );
    if (plans.length === 0) {
      store.set(contentAtoms.resetSelectionAtom);
      return false;
    }
    if (store.get(confirmSessionDeletionAtom)) {
      const { title, message } = describeBulkDeletion(selectedSessionKeys.size, linkedCount);
      const confirmed = await confirmAction({
        title,
        message,
        confirmLabel: 'Delete',
        destructive: true,
      });
      if (!confirmed) {
        return false;
      }
    }
    void feedback.destructive();
    for (const plan of plans) {
      for (const chatId of plan.affectedChatIds) {
        plan.source.removeChat(chatId);
      }
    }

    let failedCount = 0;
    const restoredKeys = new Set<string>();
    const activeProfileId = store.get(activeProfileIdAtom);
    const selectedChatId = store.get(selectedChatIdAtom);
    let deletedActiveChat = false;
    for (const plan of plans) {
      const { failedFamilies, deletedChatIds } = await deleteChatFamilies(
        plan.source.entry.api,
        plan.families,
      );
      failedCount += failedFamilies.length;
      for (const chatId of restoreChatFamilies(failedFamilies, plan.source.restoreChat)) {
        restoredKeys.add(drawerSessionKey(plan.profileId, chatId));
      }
      if (
        selectedChatId &&
        activeProfileId === plan.profileId &&
        deletedChatIds.has(selectedChatId)
      ) {
        deletedActiveChat = true;
      }
    }

    if (failedCount > 0) {
      const { title, message } = describeBulkDeleteFailure(failedCount);
      Alert.alert(title, message);
      store.set(
        contentAtoms.selectedChatIdsAtom,
        new Set(Array.from(selectedSessionKeys).filter((key) => restoredKeys.has(key))),
      );
    } else {
      store.set(contentAtoms.resetSelectionAtom);
    }
    if (deletedActiveChat) {
      onNewChat({ keepDrawerOpen: true });
    }
    return failedCount === 0;
  }, [contentAtoms, onNewChat, store]);

  return (
    <DrawerContentAtomsContext.Provider value={contentAtoms}>
      {entries.map((entry, index) => {
        const bundle = sourceBundles[index];
        if (!bundle) {
          return null;
        }
        return (
          <ProfileDrawerSource
            key={entry.profile.id}
            active={active}
            atoms={bundle.atoms}
            entry={entry}
            registryRef={sourceRegistryRef}
          />
        );
      })}
      <DrawerContentStateEffects
        active={active}
        refreshAttentionRequests={refreshAttentionRequests}
        resetPollTimer={resetPollTimer}
      />
      <DrawerContentView
        handleClose={onClose}
        handleDeleteChat={handleDeleteChat}
        handleDeleteSelectedChats={handleDeleteSelectedChats}
        handleNavigate={handleNavigate}
        handleNewChat={handleNewChat}
        handleOpenConnection={handleOpenConnection}
        handleSelectChat={handleSelectChat}
        refreshDrawer={refreshDrawer}
        retryDeepChatListRef={retryDeepChatListRef}
      />
    </DrawerContentAtomsContext.Provider>
  );
});

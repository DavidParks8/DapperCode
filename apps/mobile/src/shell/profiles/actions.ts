import { atom } from 'jotai';
import { router } from 'expo-router';

import { routes } from '@shell/navigation/routes';
import { replaceRoot } from '@shell/navigation/routeNavigation';
import { activeProfileIdAtom } from '@shell/state/bridge/atoms';
import {
  pendingNewChatDraftAtom,
  pendingProfileNavigationTargetAtom,
} from '@shell/state/chat/atoms';
import { mainScreenCommandsAtom } from '@shell/state/commands';
import { closeDrawerAtom } from '@shell/state/drawer/atoms';

export interface OpenProfileOptions {
  /** Carry an unsent new-chat draft into the destination profile's new-chat screen. */
  preserveNewChatDraft?: boolean;
}

/** Opens a new chat in another profile; the profile route boundary activates it. */
export const openProfileAtom = atom(
  null,
  (get, set, profileId: string, options: OpenProfileOptions = {}): void => {
    set(closeDrawerAtom);
    if (get(activeProfileIdAtom) === profileId) {
      return;
    }
    const carriedDraft = options.preserveNewChatDraft
      ? (get(mainScreenCommandsAtom)?.takeNewChatDraft?.() ?? null)
      : null;
    set(
      pendingNewChatDraftAtom,
      carriedDraft ? { targetProfileId: profileId, draft: carriedDraft } : null,
    );
    set(pendingProfileNavigationTargetAtom, { profileId, chatId: 'new' });
    replaceRoot(routes.newChat(profileId));
  },
);

/** Starts pairing another bridge from wherever profiles are listed. */
export const addBridgeProfileAtom = atom(null, (get, set): void => {
  const profileId = get(activeProfileIdAtom);
  set(closeDrawerAtom);
  if (!profileId) {
    replaceRoot(routes.onboarding);
    return;
  }
  // Anchored so cancelling lands on Settings rather than dropping its index route.
  router.push(routes.settingsConnection(profileId, 'add'), { withAnchor: true });
});

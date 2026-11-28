import { useAtomValue, useSetAtom } from 'jotai';
import { useMemo } from 'react';

import type { SelectionSheetOption } from '@shared/ui/SelectionSheet';
import {
  activeProfileAtom,
  bridgeConnectedAtom,
  bridgeConnectedByProfileAtom,
  localProfileAvailableAtom,
  shellProfilesAtom,
} from '@shell/state/bridge/atoms';
import type { ShellProfile } from '@shell/state/localProfile';
import { addBridgeProfileAtom, openProfileAtom } from './actions';
import { useLocalSetup } from './localSetup';
import { describeProfile, profileSummary, type ProfilePresentation } from './profilePresentation';

export interface ProfileChoices {
  active: ShellProfile | null;
  activePresentation: ProfilePresentation | null;
  /** Whether there is a choice to offer: several profiles, or the built-in local one. */
  offerChoice: boolean;
  /** Non-null when there are exactly two profiles so tapping the capsule can flip in one tap. */
  quickToggleTarget: ShellProfile | null;
  /** Flips straight to `quickToggleTarget` while preserving any unsent new-chat draft. */
  toggleTarget: () => void;
  /** Profiles, then "Add bridge". `onDone` runs before the selected action (closing a sheet). */
  options: (onDone: () => void) => SelectionSheetOption[];
}

/** Every place agents can run, with live state, shared by new-chat and profile pickers. */
export function useProfileChoices(): ProfileChoices {
  const profiles = useAtomValue(shellProfilesAtom);
  const active = useAtomValue(activeProfileAtom);
  const bridgeConnected = useAtomValue(bridgeConnectedAtom);
  const connectedByProfile = useAtomValue(bridgeConnectedByProfileAtom);
  const localAvailable = useAtomValue(localProfileAvailableAtom);
  // Profiles only present the local setup summary, so other setup changes keep the choices.
  const localSummary = useLocalSetup()?.summary ?? null;
  const openProfile = useSetAtom(openProfileAtom);
  const addBridge = useSetAtom(addBridgeProfileAtom);

  return useMemo(() => {
    const present = (profile: ShellProfile) => {
      const hasKnownConnection = Object.prototype.hasOwnProperty.call(
        connectedByProfile,
        profile.id,
      );
      const connected = hasKnownConnection
        ? Boolean(connectedByProfile[profile.id])
        : profile.id === active?.id
          ? bridgeConnected
          : false;
      return describeProfile(profile, {
        active: profile.id === active?.id || hasKnownConnection,
        bridgeConnected: connected,
        localSetup: localSummary === null ? null : { summary: localSummary },
      });
    };
    const quickToggleTarget =
      profiles.length === 2 && active
        ? (profiles.find((profile) => profile.id !== active.id) ?? null)
        : null;
    return {
      active,
      activePresentation: active ? present(active) : null,
      offerChoice: profiles.length > 1 || localAvailable,
      quickToggleTarget,
      toggleTarget: () => {
        if (quickToggleTarget) {
          openProfile(quickToggleTarget.id, { preserveNewChatDraft: true });
        }
      },
      options: (onDone) => [
        ...profiles.map((profile) => {
          const presentation = present(profile);
          return {
            key: profile.id,
            title: profile.name,
            description: profileSummary(presentation),
            icon: presentation.icon,
            selected: profile.id === active?.id,
            onPress: () => {
              onDone();
              openProfile(profile.id, { preserveNewChatDraft: true });
            },
          };
        }),
        {
          key: 'add-bridge',
          title: 'Add bridge',
          description: 'Pair DapperCode on another computer',
          icon: 'add-circle-outline' as const,
          onPress: () => {
            onDone();
            addBridge();
          },
        },
      ],
    };
  }, [
    active,
    addBridge,
    bridgeConnected,
    connectedByProfile,
    localAvailable,
    localSummary,
    openProfile,
    profiles,
  ]);
}

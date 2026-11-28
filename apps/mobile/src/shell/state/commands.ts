import { atom } from 'jotai';

import type { Chat } from '@bridge/types/types';

/**
 * Imperative entry points a screen registers while mounted. They replace the
 * `MainScreenHandle` refs that used to be threaded through props.
 */
export interface MainScreenCommands {
  openChat: (id: string, optimisticChat?: Chat | null) => void;
  startNewChat: () => void;
  /** Reads and clears an unsent new-chat draft when switching inference targets before sending. */
  takeNewChatDraft?: () => string | null;
}

export const mainScreenCommandsAtom = atom<MainScreenCommands | null>(null);

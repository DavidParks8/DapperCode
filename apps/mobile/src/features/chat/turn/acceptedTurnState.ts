import { getMessageText } from '@bridge/messages';
import type { Chat } from '@bridge/types/types';
import { normalizeChatMessageMatchContent } from '../helpers/helpers';
import { resolveEquivalentChat } from '../state/chatState';

type AcceptedTurnStateArgs = {
  result: { turnId: string | null; chat: Chat | null };
  targetChatId: string;
  selectedChatRef: { current: Chat | null };
  registerTurnStarted: (threadId: string, turnId: string) => void;
  interruptLatestTurn: (threadId: string) => Promise<void>;
  setActiveTurnId: (value: string | null) => void;
  setStoppingTurn: (value: boolean) => void;
  stopRequestedRef: { current: boolean };
  mergeChatWithPendingOptimisticMessages: (chat: Chat) => Chat;
  setSelectedChat: (value: Chat) => void;
  setShowDelayedGenericRunningActivity: (value: boolean) => void;
  setActivity: (value: { tone: 'running'; title: string }) => void;
  bumpRunWatchdog: () => void;
};

function handleAcceptedTurnWithoutId(args: AcceptedTurnStateArgs): void {
  args.setActiveTurnId(null);
  if (args.stopRequestedRef.current) {
    void args.interruptLatestTurn(args.targetChatId);
    return;
  }
  args.setStoppingTurn(false);
}

export function registerAcceptedTurn(args: AcceptedTurnStateArgs, isStillSelected: boolean): void {
  const selectedChat =
    isStillSelected && args.selectedChatRef.current?.id === args.targetChatId
      ? args.selectedChatRef.current
      : null;
  const alreadySettled = selectedChat?.status === 'complete' || selectedChat?.status === 'error';
  if (args.result.turnId && !alreadySettled) {
    args.registerTurnStarted(args.targetChatId, args.result.turnId);
  }
  if (!isStillSelected) {
    return;
  }
  if (!args.result.turnId) {
    handleAcceptedTurnWithoutId(args);
    return;
  }
  if (alreadySettled) {
    return;
  }
  args.setStoppingTurn(false);
  args.stopRequestedRef.current = false;
}

export function applyPendingAcceptedTurn(
  args: AcceptedTurnStateArgs,
  resolvedChat: Chat | null,
): boolean {
  if (args.result.chat !== null) {
    return false;
  }
  if (resolvedChat?.status === 'complete' || resolvedChat?.status === 'error') {
    return true;
  }

  if (resolvedChat) {
    const nowIso = new Date().toISOString();
    const runningChat: Chat = {
      ...resolvedChat,
      status: 'running',
      updatedAt: nowIso,
      statusUpdatedAt: nowIso,
      lastError: undefined,
    };
    args.selectedChatRef.current = runningChat;
    args.setSelectedChat(runningChat);
  }
  args.setShowDelayedGenericRunningActivity(true);
  args.setActivity({ tone: 'running', title: 'Working' });
  args.bumpRunWatchdog();
  return true;
}

export function resolveAcceptedTurnChat(
  args: Pick<AcceptedTurnStateArgs, 'result' | 'mergeChatWithPendingOptimisticMessages'>,
  currentChat: Chat | null,
): Chat | null {
  if (currentChat?.status === 'complete' || currentChat?.status === 'error') {
    return args.mergeChatWithPendingOptimisticMessages(currentChat);
  }
  if (!args.result.chat) {
    return currentChat;
  }
  return args.mergeChatWithPendingOptimisticMessages(
    currentChat ? resolveEquivalentChat(currentChat, args.result.chat) : args.result.chat,
  );
}

/**
 * Reverts an unaccepted optimistic user message and the synthetic `running` state applied when
 * sending on an existing chat, without clobbering a real active turn if one attached.
 */
export function revertOptimisticSentChat(
  prev: Chat,
  messageId: string,
  previous: {
    status: Chat['status'] | null;
    lastError: string | undefined;
    preview: string | null;
  },
): Chat {
  const nextMessages = prev.messages.filter((message) => message.id !== messageId);
  if (nextMessages.length === prev.messages.length) {
    return prev;
  }
  const latestMessage = nextMessages.at(-1);
  const fallbackPreview =
    normalizeChatMessageMatchContent(latestMessage ? getMessageText(latestMessage) : '').slice(
      0,
      120,
    ) || '';
  const restoredStatus =
    prev.status === 'running' &&
    !prev.activeTurnId &&
    previous.status !== null &&
    previous.status !== 'running'
      ? previous.status
      : null;
  return {
    ...prev,
    status: restoredStatus ?? prev.status,
    ...(restoredStatus !== null && previous.lastError !== undefined
      ? { lastError: previous.lastError }
      : {}),
    lastMessagePreview:
      previous.preview ?? (fallbackPreview.length > 0 ? fallbackPreview : prev.lastMessagePreview),
    messages: nextMessages,
  };
}

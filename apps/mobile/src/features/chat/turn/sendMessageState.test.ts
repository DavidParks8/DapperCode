import type { Chat } from '@bridge/types/types';
import {
  applyPendingAcceptedTurn,
  registerAcceptedTurn,
  resolveAcceptedTurnChat,
} from './acceptedTurnState';
import {
  createQueuedMessageState,
  createSentMessageState,
  type StartedTurnResultArgs,
} from './sendMessageState';

function chat(id: string, status: Chat['status'] = 'complete'): Chat {
  return {
    id,
    title: id,
    status,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    statusUpdatedAt: '2026-01-01T00:00:00.000Z',
    lastMessagePreview: '',
    cwd: '/workspace',
    agentId: 'codex',
    messages: [
      {
        id: `${id}-user`,
        role: 'user',
        content: 'Earlier prompt',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  };
}

describe('accepted send state', () => {
  it('only creates an optimistic queue card from live active-turn state', () => {
    const queueOptimisticQueuedMessage = jest.fn(() => ({
      id: 'queued-placeholder',
      content: 'Follow up',
      createdAt: '2026-01-01T00:00:01.000Z',
    }));
    const idleChat = chat('target', 'idle');
    const staleRuntimeSnapshot = {
      activeTurnId: 'turn-stale',
      updatedAtMs: Date.now(),
    };

    const idleState = createQueuedMessageState({
      targetChatId: idleChat.id,
      content: 'Follow up',
      selectedThreadSnapshot: staleRuntimeSnapshot,
      activeTurnId: null,
      selectedChat: idleChat,
      pendingApproval: null,
      pendingUserInputRequest: null,
      queueOptimisticQueuedMessage,
    });

    expect(idleState.likelyQueuesLocally).toBe(true);
    expect(idleState.optimisticQueuedMessage).toBeNull();
    expect(queueOptimisticQueuedMessage).not.toHaveBeenCalled();

    const activeState = createQueuedMessageState({
      targetChatId: idleChat.id,
      content: 'Follow up',
      selectedThreadSnapshot: null,
      activeTurnId: 'turn-current',
      selectedChat: idleChat,
      pendingApproval: null,
      pendingUserInputRequest: null,
      queueOptimisticQueuedMessage,
    });

    expect(activeState.optimisticQueuedMessage).toEqual(
      expect.objectContaining({ content: 'Follow up' }),
    );
    expect(queueOptimisticQueuedMessage).toHaveBeenCalledTimes(1);
  });

  it('promotes a queued placeholder without switching chats or changing its original ordinal', () => {
    const targetChat = chat('target');
    const otherChat = chat('other');
    const selectedChatRef = { current: targetChat };
    const selectedChatIdRef = { current: targetChat.id as string | null };
    const queueOptimisticUserMessage = jest.fn();
    const scrollToBottomReliable = jest.fn();
    let selectedChat: Chat | null = targetChat;
    const state = createSentMessageState({
      targetChatId: targetChat.id,
      content: 'New prompt',
      turnMentions: [],
      turnLocalImages: [],
      optimisticQueuedMessage: { id: 'queued-placeholder' },
      queueOptimisticUserMessage,
      discardOptimisticUserMessage: jest.fn(),
      setSelectedChat: (update) => {
        selectedChat = typeof update === 'function' ? update(selectedChat) : update;
      },
      selectedChatIdRef,
      selectedChatState: targetChat,
      selectedChatRef,
      scrollToBottomReliable,
    });

    selectedChat = otherChat;
    selectedChatRef.current = otherChat;
    selectedChatIdRef.current = otherChat.id;
    state.promoteQueuedToSentMessage();

    expect(selectedChat).toBe(otherChat);
    expect(selectedChatRef.current).toBe(otherChat);
    expect(queueOptimisticUserMessage).toHaveBeenCalledWith(
      targetChat.id,
      expect.objectContaining({ content: 'New prompt' }),
      { userOrdinal: 2 },
    );
    expect(scrollToBottomReliable).not.toHaveBeenCalled();
  });

  it('interrupts the latest turn when an accepted send has no turn id', () => {
    const targetChat = chat('target', 'running');
    const stopRequestedRef = { current: true };
    const interruptLatestTurn = jest.fn().mockResolvedValue('resolved-turn');
    const args = {
      result: { turnId: null, chat: null },
      targetChatId: targetChat.id,
      selectedChatRef: { current: targetChat },
      registerTurnStarted: jest.fn(),
      interruptLatestTurn,
      setActiveTurnId: jest.fn(),
      setStoppingTurn: jest.fn(),
      stopRequestedRef,
    } as unknown as StartedTurnResultArgs;

    registerAcceptedTurn(args, true);

    expect(args.setActiveTurnId).toHaveBeenCalledWith(null);
    expect(interruptLatestTurn).toHaveBeenCalledWith(targetChat.id);
    expect(args.setStoppingTurn).not.toHaveBeenCalled();
    expect(stopRequestedRef.current).toBe(true);
  });

  it('does not resurrect a turn that settled before hydration completed', () => {
    const targetChat = chat('target', 'complete');
    const args = {
      result: { turnId: 'turn-complete', chat: null },
      targetChatId: targetChat.id,
      selectedChatRef: { current: targetChat },
      registerTurnStarted: jest.fn(),
      interruptLatestTurn: jest.fn(),
      setActiveTurnId: jest.fn(),
      setStoppingTurn: jest.fn(),
      stopRequestedRef: { current: false },
      mergeChatWithPendingOptimisticMessages: jest.fn((value: Chat) => value),
      setSelectedChat: jest.fn(),
      setShowDelayedGenericRunningActivity: jest.fn(),
      setActivity: jest.fn(),
      bumpRunWatchdog: jest.fn(),
    } as unknown as StartedTurnResultArgs;

    registerAcceptedTurn(args, true);
    expect(applyPendingAcceptedTurn(args, targetChat)).toBe(true);

    expect(args.registerTurnStarted).not.toHaveBeenCalled();
    expect(args.setSelectedChat).not.toHaveBeenCalled();
    expect(args.setActivity).not.toHaveBeenCalled();
    expect(args.bumpRunWatchdog).not.toHaveBeenCalled();

    const staleHydratedArgs = {
      ...args,
      result: { turnId: 'turn-complete', chat: chat('target', 'running') },
    } as StartedTurnResultArgs;
    expect(resolveAcceptedTurnChat(staleHydratedArgs, targetChat)).toBe(targetChat);
  });

  it('restores pre-send status and selectedChatRef when clearSentMessage reverts an unaccepted send', () => {
    const targetChat = chat('target', 'idle');
    const selectedChatRef = { current: targetChat };
    const selectedChatIdRef = { current: targetChat.id as string | null };
    let selectedChat: Chat | null = targetChat;
    const state = createSentMessageState({
      targetChatId: targetChat.id,
      content: 'Retry prompt',
      turnMentions: [],
      turnLocalImages: [],
      optimisticQueuedMessage: null,
      queueOptimisticUserMessage: jest.fn(),
      discardOptimisticUserMessage: jest.fn(),
      setSelectedChat: (update) => {
        selectedChat = typeof update === 'function' ? update(selectedChat) : update;
      },
      selectedChatIdRef,
      selectedChatState: targetChat,
      selectedChatRef,
      scrollToBottomReliable: jest.fn(),
    });

    state.applySentMessage();
    expect(selectedChat?.status).toBe('running');
    expect(selectedChat?.messages).toHaveLength(2);
    expect(selectedChatRef.current?.status).toBe('running');

    state.clearSentMessage();
    expect(selectedChat?.status).toBe('idle');
    expect(selectedChat?.messages).toHaveLength(1);
    expect(selectedChatRef.current).toBe(selectedChat);

    // Never clobber a real active turn if one attached before cleanup.
    const activeChat: Chat = { ...chat('active', 'running'), activeTurnId: 'turn-live' };
    const activeRef = { current: activeChat };
    let activeSelected: Chat | null = activeChat;
    const activeState = createSentMessageState({
      targetChatId: activeChat.id,
      content: 'Follow-up',
      turnMentions: [],
      turnLocalImages: [],
      optimisticQueuedMessage: null,
      queueOptimisticUserMessage: jest.fn(),
      discardOptimisticUserMessage: jest.fn(),
      setSelectedChat: (update) => {
        activeSelected = typeof update === 'function' ? update(activeSelected) : update;
      },
      selectedChatIdRef: { current: activeChat.id },
      selectedChatState: activeChat,
      selectedChatRef: activeRef,
      scrollToBottomReliable: jest.fn(),
    });
    activeState.applySentMessage();
    activeState.clearSentMessage();
    expect(activeSelected?.status).toBe('running');
  });
});

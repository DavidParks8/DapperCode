import type {
  AgentDescriptor,
  ChatSummary,
  PendingApproval,
  PendingUserInputRequest,
} from '@bridge/types/types';
import type { WorkspaceChatLimit } from '@shell/state/appSettings';
import { findAgentDescriptor, getAgentLabel } from '@shared/agents';
import { isSubAgentSource } from '@bridge/client/clientChatListInternals';
import { buildChatWorkspaceSections } from '@shell/navigation/chatThreadTree';
import {
  isDrawerChatRunning,
  type DrawerRunIndicatorMap,
} from '@shell/navigation/drawerRuntimeIndicators';

export type DrawerAttentionLane = 'attention' | 'working' | 'recent';
export type DrawerAttentionReason = 'approval' | 'input' | 'error' | null;

const SESSION_KEY_SEPARATOR = '\u0000';

/** Stable key identifying a session within its owning profile across the unified drawer. */
export function drawerSessionKey(profileId: string, chatId: string): string {
  return profileId ? `${profileId}${SESSION_KEY_SEPARATOR}${chatId}` : chatId;
}

export function parseDrawerSessionKey(key: string): { profileId: string; chatId: string } {
  const separatorIndex = key.indexOf(SESSION_KEY_SEPARATOR);
  if (separatorIndex < 0) {
    return { profileId: '', chatId: key };
  }
  return {
    profileId: key.slice(0, separatorIndex),
    chatId: key.slice(separatorIndex + 1),
  };
}

export interface DrawerFolderOption {
  key: string | null;
  label: string;
  subtitle?: string;
  itemCount: number;
}

export interface DrawerAttentionRow {
  rowKey: string;
  profileId: string;
  profileName: string;
  isLocal: boolean;
  /** Shown on the context line only when needed to distinguish between multiple bridges. */
  sourceLabel: string | null;
  chat: ChatSummary;
  lane: DrawerAttentionLane;
  attentionReason: DrawerAttentionReason;
  stateLabel: string;
  agentLabel: string;
  workspaceKey: string;
  workspaceLabel: string;
  indentLevel: number;
}

export interface DrawerAttentionSection {
  key: DrawerAttentionLane;
  title: string;
  itemCount: number;
  data: DrawerAttentionRow[];
}

export interface DrawerAttentionModel {
  sections: DrawerAttentionSection[];
  folderOptions: DrawerFolderOption[];
  selectedFolderLabel: string;
  attentionCount: number;
  workingCount: number;
  recentCount: number;
  visibleChatCount: number;
  sessionCount: number;
}

export interface DrawerAttentionSource {
  profileId: string;
  profileName: string;
  isLocal: boolean;
  chats: ChatSummary[];
  agents: AgentDescriptor[];
  runIndicatorsByThread: DrawerRunIndicatorMap;
  pendingApprovals: PendingApproval[];
  pendingUserInputs: PendingUserInputRequest[];
}

interface PendingInteractionSummary {
  approvalCount: number;
  inputCount: number;
  latestRequestedAt: string;
}

interface BuildDrawerAttentionModelOptions {
  chats: ChatSummary[];
  agents: AgentDescriptor[];
  runIndicatorsByThread: DrawerRunIndicatorMap;
  pendingApprovals: PendingApproval[];
  pendingUserInputs: PendingUserInputRequest[];
  selectedFolderKey: string | null;
  workspaceChatLimit: WorkspaceChatLimit;
}

interface BuildUnifiedDrawerAttentionModelOptions {
  sources: DrawerAttentionSource[];
  selectedFolderKey: string | null;
  workspaceChatLimit: WorkspaceChatLimit;
}

const LANE_TITLES: Record<DrawerAttentionLane, string> = {
  attention: 'Needs your attention',
  working: 'Working now',
  recent: 'Recent',
};

function resolveDrawerAttentionLane(
  pending: PendingInteractionSummary | undefined,
  running: boolean,
  chat: ChatSummary,
): DrawerAttentionLane {
  if (pending) {
    return 'attention';
  }
  if (running) {
    return 'working';
  }
  if (chat.status === 'error') {
    return 'attention';
  }
  return 'recent';
}

function resolveDrawerAttentionReason(
  pending: PendingInteractionSummary | undefined,
  running: boolean,
  chat: ChatSummary,
): DrawerAttentionReason {
  if (pending) {
    return pending.approvalCount > 0 ? 'approval' : 'input';
  }
  if (!running && chat.status === 'error') {
    return 'error';
  }
  return null;
}

function resolveRowAgentLabel(source: DrawerAttentionSource, chat: ChatSummary): string {
  if (source.isLocal && !findAgentDescriptor(source.agents, chat.agentId)) {
    return source.profileName || 'On this iPhone';
  }
  return getAgentLabel(source.agents, chat.agentId);
}

export function buildDrawerAttentionModel(
  options: BuildDrawerAttentionModelOptions,
): DrawerAttentionModel {
  return buildUnifiedDrawerAttentionModel({
    sources: [
      {
        profileId: '',
        profileName: '',
        isLocal: false,
        chats: options.chats,
        agents: options.agents,
        runIndicatorsByThread: options.runIndicatorsByThread,
        pendingApprovals: options.pendingApprovals,
        pendingUserInputs: options.pendingUserInputs,
      },
    ],
    selectedFolderKey: options.selectedFolderKey,
    workspaceChatLimit: options.workspaceChatLimit,
  });
}

export function buildUnifiedDrawerAttentionModel({
  sources,
  selectedFolderKey,
  workspaceChatLimit,
}: BuildUnifiedDrawerAttentionModelOptions): DrawerAttentionModel {
  const multiSource = sources.length > 1;
  const bridgeSourceCount = sources.filter((source) => !source.isLocal).length;

  const folderEntries: Array<{
    key: string;
    label: string;
    subtitle?: string;
    itemCount: number;
    latestUpdatedAt: string;
  }> = [];
  const preparedSources = sources.map((source) => {
    const workspaceSections = buildChatWorkspaceSections(source.chats);
    const workspaceByChatId = new Map<
      string,
      { key: string; label: string; indentLevel: number }
    >();
    const keyedSections = workspaceSections.map((section) => {
      const scopedKey = multiSource ? drawerSessionKey(source.profileId, section.key) : section.key;
      for (const row of section.data) {
        workspaceByChatId.set(row.chat.id, {
          key: scopedKey,
          label: section.title,
          indentLevel: row.indentLevel,
        });
      }
      const subtitle = multiSource
        ? source.isLocal
          ? section.subtitle
            ? `${section.subtitle} · ${source.profileName}`
            : source.profileName
          : bridgeSourceCount > 1
            ? section.subtitle
              ? `${section.subtitle} · ${source.profileName}`
              : source.profileName
            : section.subtitle
        : section.subtitle;
      const latestUpdatedAt = section.data[0]?.chat.updatedAt ?? '';
      folderEntries.push({
        key: scopedKey,
        label: section.title,
        subtitle,
        itemCount: section.itemCount,
        latestUpdatedAt,
      });
      return { ...section, key: scopedKey };
    });
    return {
      source,
      workspaceSections: keyedSections,
      workspaceByChatId,
      pendingByThread: buildPendingInteractionMap(
        source.pendingApprovals,
        source.pendingUserInputs,
      ),
    };
  });

  folderEntries.sort((left, right) => right.latestUpdatedAt.localeCompare(left.latestUpdatedAt));

  const totalChatEntries = sources.reduce((total, source) => total + source.chats.length, 0);
  const folderOptions: DrawerFolderOption[] = [
    {
      key: null,
      label: 'All folders',
      itemCount: totalChatEntries,
    },
    ...folderEntries.map(({ key, label, subtitle, itemCount }) => ({
      key,
      label,
      subtitle,
      itemCount,
    })),
  ];
  const selectedFolder = folderOptions.find((option) => option.key === selectedFolderKey);
  const folderPickerLabels = getDrawerFolderPickerLabels(folderOptions);
  const selectedFolderIndex = selectedFolder ? folderOptions.indexOf(selectedFolder) : 0;
  const resolvedFolderKey = selectedFolder?.key ?? null;

  const rowsByLane: Record<DrawerAttentionLane, DrawerAttentionRow[]> = {
    attention: [],
    working: [],
    recent: [],
  };
  const pendingAtByRowKey = new Map<string, string>();
  let sessionCount = 0;

  for (const prepared of preparedSources) {
    const { source, workspaceSections, workspaceByChatId, pendingByThread } = prepared;
    sessionCount += source.chats.filter((chat) => !isSubAgentSource(chat.sourceKind)).length;
    const visibleChatIds = buildVisibleChatIdSet(
      workspaceSections,
      resolvedFolderKey,
      workspaceChatLimit,
      pendingByThread,
      source.runIndicatorsByThread,
    );
    const sourceLabel = !source.isLocal && bridgeSourceCount > 1 ? source.profileName : null;

    for (const chat of source.chats) {
      if (!visibleChatIds.has(chat.id)) {
        continue;
      }
      const workspace = workspaceByChatId.get(chat.id);
      if (!workspace) {
        continue;
      }
      const pending = pendingByThread.get(chat.id);
      const running = isDrawerChatRunning(chat, source.runIndicatorsByThread);
      const lane = resolveDrawerAttentionLane(pending, running, chat);
      // Sub-agents belong to their parent session and are reported inside its
      // transcript, so they only earn a row of their own when they need the user.
      if (lane !== 'attention' && isSubAgentSource(chat.sourceKind)) {
        continue;
      }
      const rowKey = drawerSessionKey(source.profileId, chat.id);
      if (pending) {
        pendingAtByRowKey.set(rowKey, pending.latestRequestedAt);
      }
      rowsByLane[lane].push({
        rowKey,
        profileId: source.profileId,
        profileName: source.profileName,
        isLocal: source.isLocal,
        sourceLabel,
        chat,
        lane,
        attentionReason: resolveDrawerAttentionReason(pending, running, chat),
        stateLabel: getStateLabel(chat, pending, running),
        agentLabel: resolveRowAgentLabel(source, chat),
        workspaceKey: workspace.key,
        workspaceLabel: workspace.label,
        indentLevel: workspace.indentLevel,
      });
    }
  }

  for (const rows of Object.values(rowsByLane)) {
    rows.sort((left, right) => {
      const leftPendingAt = pendingAtByRowKey.get(left.rowKey);
      const rightPendingAt = pendingAtByRowKey.get(right.rowKey);
      return (rightPendingAt ?? right.chat.updatedAt).localeCompare(
        leftPendingAt ?? left.chat.updatedAt,
      );
    });
  }

  const sections = (Object.keys(rowsByLane) as DrawerAttentionLane[])
    .filter((lane) => rowsByLane[lane].length > 0)
    .map((lane) => ({
      key: lane,
      title: LANE_TITLES[lane],
      itemCount: rowsByLane[lane].length,
      data: rowsByLane[lane],
    }));

  return {
    sections,
    folderOptions,
    selectedFolderLabel: folderPickerLabels[selectedFolderIndex] ?? 'All folders',
    attentionCount: rowsByLane.attention.length,
    workingCount: rowsByLane.working.length,
    recentCount: rowsByLane.recent.length,
    visibleChatCount:
      rowsByLane.attention.length + rowsByLane.working.length + rowsByLane.recent.length,
    // Sub-agents are reported inside their parent's transcript rather than as sessions of
    // their own, so counting them makes the footer contradict the list above it.
    sessionCount,
  };
}

export function getDrawerFolderPickerLabels(options: DrawerFolderOption[]): string[] {
  const labelCounts = new Map<string, number>();
  for (const option of options) {
    if (option.key) {
      labelCounts.set(option.label, (labelCounts.get(option.label) ?? 0) + 1);
    }
  }
  const labels = options.map((option) => {
    if (!option.key || (labelCounts.get(option.label) ?? 0) <= 1) {
      return option.label;
    }
    return `${option.label} — ${option.subtitle ?? option.key}`;
  });
  const generatedLabelCounts = new Map<string, number>();
  for (const label of labels) {
    generatedLabelCounts.set(label, (generatedLabelCounts.get(label) ?? 0) + 1);
  }
  return labels.map((label, index) => {
    const option = options[index];
    return option?.key && (generatedLabelCounts.get(label) ?? 0) > 1
      ? `${option.label} — ${option.key}`
      : label;
  });
}

function buildPendingInteractionMap(
  approvals: PendingApproval[],
  userInputs: PendingUserInputRequest[],
): Map<string, PendingInteractionSummary> {
  const pendingByThread = new Map<string, PendingInteractionSummary>();
  for (const approval of approvals) {
    const existing = pendingByThread.get(approval.threadId);
    pendingByThread.set(approval.threadId, {
      approvalCount: (existing?.approvalCount ?? 0) + 1,
      inputCount: existing?.inputCount ?? 0,
      latestRequestedAt: latestTimestamp(existing?.latestRequestedAt, approval.requestedAt),
    });
  }
  for (const input of userInputs) {
    const existing = pendingByThread.get(input.threadId);
    pendingByThread.set(input.threadId, {
      approvalCount: existing?.approvalCount ?? 0,
      inputCount: (existing?.inputCount ?? 0) + 1,
      latestRequestedAt: latestTimestamp(existing?.latestRequestedAt, input.requestedAt),
    });
  }
  return pendingByThread;
}

function buildVisibleChatIdSet(
  workspaceSections: ReturnType<typeof buildChatWorkspaceSections>,
  selectedFolderKey: string | null,
  workspaceChatLimit: WorkspaceChatLimit,
  pendingByThread: Map<string, PendingInteractionSummary>,
  runIndicatorsByThread: DrawerRunIndicatorMap,
): Set<string> {
  const visible = new Set<string>();
  for (const section of workspaceSections) {
    if (selectedFolderKey && section.key !== selectedFolderKey) {
      continue;
    }
    // Sub-agents without a pending interaction are never rendered, so they must
    // not consume the per-workspace budget and push real sessions out of view.
    const listable = section.data.filter(
      (row) => !isSubAgentSource(row.chat.sourceKind) || pendingByThread.has(row.chat.id),
    );
    const rows =
      selectedFolderKey || workspaceChatLimit === null
        ? listable
        : listable.slice(0, workspaceChatLimit);
    for (const row of rows) {
      visible.add(row.chat.id);
    }
    for (const row of section.data) {
      const needsUser = pendingByThread.has(row.chat.id) || row.chat.status === 'error';
      if (
        needsUser ||
        (!isSubAgentSource(row.chat.sourceKind) &&
          isDrawerChatRunning(row.chat, runIndicatorsByThread))
      ) {
        visible.add(row.chat.id);
      }
    }
  }
  return visible;
}

function getStateLabel(
  chat: ChatSummary,
  pending: PendingInteractionSummary | undefined,
  running: boolean,
): string {
  if (pending) {
    const requestCount = pending.approvalCount + pending.inputCount;
    if (requestCount > 1) {
      return `${requestCount} requests`;
    }
    return pending.approvalCount > 0 ? 'Approval requested' : 'Input requested';
  }
  if (running) {
    return 'Working';
  }
  if (chat.status === 'error') {
    return 'Failed';
  }
  return chat.status === 'complete' ? 'Complete' : 'Idle';
}

function latestTimestamp(left: string | undefined, right: string): string {
  return left && left.localeCompare(right) > 0 ? left : right;
}

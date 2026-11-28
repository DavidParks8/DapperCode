import { Ionicons } from '@expo/vector-icons';
import { useAtomValue, useSetAtom } from 'jotai';
import { memo, type RefObject } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  SectionList,
  Text,
  View,
} from 'react-native';
import { controlAccessibilityState, decorativeAccessibilityProps } from '@shared/accessibility';
import type { AppTheme } from '@shared/theme';
import { SwipeToDeleteRow } from '@shared/ui/SwipeToDeleteRow';
import type { DrawerAttentionLane, DrawerAttentionRow } from '@shell/navigation/drawerAttention';
import type { DrawerContentStyles } from '@shell/navigation/drawerContentStyles';
import { relativeTime } from '@shell/navigation/drawerContentHelpers';
import { useDrawerContentAtoms } from '@shell/navigation/drawerContentViewContext';

export interface DrawerChatListProps {
  handleDeleteChat: (profileId: string, chatId: string) => Promise<boolean>;
  handleSelectChat: (profileId: string, chatId: string) => void;
  refreshDrawer: () => Promise<void>;
  retryDeepChatListRef: RefObject<() => Promise<void>>;
  styles: DrawerContentStyles;
  theme: AppTheme;
}

export const DrawerChatList = memo(function DrawerChatList({
  handleDeleteChat,
  handleSelectChat,
  refreshDrawer,
  retryDeepChatListRef,
  styles,
  theme,
}: DrawerChatListProps) {
  const atoms = useDrawerContentAtoms();
  const {
    activeProfileId,
    collapsedLaneKeys,
    isSearching,
    loading,
    loadingOlderChats,
    noticeMessages,
    refreshing,
    resolvedEmptyHint,
    resolvedEmptyTitle,
    searchQuery,
    selectedChatId,
    selectedChatIds,
    selectionMode,
    visibleAttentionSections,
    wsConnected,
  } = useAtomValue(atoms.listStateAtom);
  const toggleAttentionSection = useSetAtom(atoms.toggleAttentionSectionAtom);
  const toggleChatSelection = useSetAtom(atoms.toggleChatSelectionAtom);
  const retryDrawerData = () => {
    void Promise.all([retryDeepChatListRef.current(), refreshDrawer()]);
  };
  const notice =
    !wsConnected && noticeMessages.length > 0 ? (
      <Pressable
        accessibilityLabel={`${noticeMessages.join(' ')} Retry`}
        accessibilityRole="button"
        onPress={retryDrawerData}
        style={({ pressed }) => [styles.notice, pressed && styles.noticePressed]}
      >
        <Ionicons
          {...decorativeAccessibilityProps}
          name="alert-circle-outline"
          size={17}
          color={theme.colors.textMuted}
        />
        <View style={styles.noticeCopy}>
          <Text style={styles.noticeTitle}>Some drawer data may be stale</Text>
          <Text style={styles.noticeMessage} numberOfLines={2}>
            {noticeMessages.join(' ')}
          </Text>
        </View>
        <Text style={styles.noticeAction}>Retry</Text>
      </Pressable>
    ) : null;

  if (loading) {
    return (
      <View
        accessibilityLabel="Loading sessions"
        accessibilityLiveRegion="polite"
        accessibilityRole="progressbar"
        style={styles.emptyState}
      >
        <ActivityIndicator color={theme.colors.textMuted} style={styles.loader} />
        <Text style={styles.emptyTitle}>Loading sessions</Text>
        <Text style={styles.emptyHint}>Syncing recent activity from your bridge.</Text>
      </View>
    );
  }

  if (visibleAttentionSections.length === 0) {
    const trimmedQuery = searchQuery.trim();
    const emptyTitle = isSearching ? `No sessions match “${trimmedQuery}”` : resolvedEmptyTitle;
    const emptyHint = isSearching
      ? 'Try a different title, workspace, agent, or status.'
      : resolvedEmptyHint;
    return (
      <ScrollView
        contentContainerStyle={styles.emptyListContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              void refreshDrawer();
            }}
            tintColor={theme.colors.textMuted}
          />
        }
        style={styles.list}
      >
        {notice}
        {/* Live region announces the genuinely-empty-drawer state; while searching, the
            debounced useAccessibilityAnnouncement channel in DrawerContent.tsx already
            announces "No sessions match", so this stays a silent visual update to avoid a
            duplicate announcement. */}
        <View accessibilityLiveRegion={isSearching ? 'none' : 'polite'} style={styles.emptyState}>
          <Ionicons
            {...decorativeAccessibilityProps}
            name={isSearching ? 'search-outline' : 'chatbubbles-outline'}
            size={21}
            color={theme.colors.textMuted}
          />
          <Text style={styles.emptyTitle}>{emptyTitle}</Text>
          <Text style={styles.emptyHint}>{emptyHint}</Text>
        </View>
      </ScrollView>
    );
  }

  return (
    <SectionList
      sections={visibleAttentionSections}
      keyExtractor={(item) => item.rowKey}
      style={styles.list}
      contentContainerStyle={styles.listContent}
      showsVerticalScrollIndicator={false}
      stickySectionHeadersEnabled={false}
      removeClippedSubviews={false}
      initialNumToRender={12}
      maxToRenderPerBatch={10}
      windowSize={9}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            void refreshDrawer();
          }}
          tintColor={theme.colors.textMuted}
        />
      }
      ListHeaderComponent={notice}
      ListFooterComponent={
        loadingOlderChats ? (
          <View style={styles.loadingMoreFooter}>
            <ActivityIndicator size="small" color={theme.colors.textMuted} />
          </View>
        ) : null
      }
      renderSectionHeader={({ section }) => {
        // While searching, matches render regardless of the lane's collapsed state (see
        // DrawerContent.tsx's visibleAttentionSections), so the header must reflect "expanded"
        // too — otherwise the chevron/accessibilityState would claim collapsed while rows are
        // visibly rendered underneath it.
        const collapsed = !isSearching && collapsedLaneKeys.has(section.key);
        // Collapsing during selection would hide rows the delete count still includes, so lanes
        // stay expanded and inert until selection ends.
        if (selectionMode) {
          return (
            <View
              accessibilityLabel={`${section.title}, ${String(section.itemCount)} ${section.itemCount === 1 ? 'session' : 'sessions'}`}
              style={styles.laneHeader}
            >
              <View
                {...decorativeAccessibilityProps}
                style={[styles.laneDot, laneDotStyle(section.key, styles)]}
              />
              <Text style={styles.laneTitle}>{section.title}</Text>
              <Text style={styles.laneCount}>{String(section.itemCount)}</Text>
            </View>
          );
        }
        return (
          <Pressable
            accessibilityLabel={`${section.title}, ${String(section.itemCount)} ${section.itemCount === 1 ? 'session' : 'sessions'}`}
            accessibilityHint="Toggles this activity section."
            accessibilityRole="button"
            accessibilityState={controlAccessibilityState({ expanded: !collapsed })}
            onPress={() => toggleAttentionSection(section.key)}
            style={({ pressed }) => [styles.laneHeader, pressed && styles.laneHeaderPressed]}
          >
            <View
              {...decorativeAccessibilityProps}
              style={[styles.laneDot, laneDotStyle(section.key, styles)]}
            />
            <Text style={styles.laneTitle}>{section.title}</Text>
            <Text style={styles.laneCount}>{String(section.itemCount)}</Text>
            <Ionicons
              {...decorativeAccessibilityProps}
              name={collapsed ? 'chevron-forward' : 'chevron-down'}
              size={14}
              color={theme.colors.textMuted}
            />
          </Pressable>
        );
      }}
      renderSectionFooter={() => <View style={styles.laneFooter} />}
      renderItem={({ item, index, section }) => {
        const isSelected =
          item.chat.id === selectedChatId &&
          (!item.profileId || item.profileId === activeProfileId);
        const isChecked = selectedChatIds.has(item.rowKey);
        const isLast = index === section.data.length - 1;
        const chatIndent = Math.min(item.indentLevel, 4) * 12;
        const chatTitle = item.chat.title || 'Untitled session';
        const contextParts = item.sourceLabel
          ? [item.workspaceLabel, item.agentLabel, item.sourceLabel]
          : [item.workspaceLabel, item.agentLabel];
        const contextLabel = contextParts.join(' · ');
        return (
          <SwipeToDeleteRow
            contentBackgroundColor={theme.colors.transparent}
            deleteAccessibilityLabel={`Delete ${chatTitle}`}
            enabled={!selectionMode}
            onDelete={() => handleDeleteChat(item.profileId, item.chat.id)}
            style={[
              styles.chatItemFrame,
              item.indentLevel > 0 && {
                marginLeft: theme.spacing.lg + chatIndent,
              },
              isLast && styles.chatItemLast,
            ]}
          >
            <Pressable
              accessibilityLabel={`${chatTitle}, ${contextParts.join(', ')}, ${item.stateLabel}`}
              accessibilityHint={
                selectionMode ? 'Toggles this session for deletion.' : 'Opens this session.'
              }
              accessibilityRole={selectionMode ? 'checkbox' : 'button'}
              accessibilityState={
                selectionMode
                  ? controlAccessibilityState({ checked: isChecked })
                  : controlAccessibilityState({ selected: isSelected })
              }
              // One VoiceOver stop per session: deleting is a custom action, not a separate control.
              accessibilityActions={
                selectionMode ? undefined : [{ name: 'delete', label: `Delete ${chatTitle}` }]
              }
              onAccessibilityAction={(event) => {
                if (event.nativeEvent.actionName === 'delete') {
                  void handleDeleteChat(item.profileId, item.chat.id);
                }
              }}
              onPress={() =>
                selectionMode
                  ? toggleChatSelection(item.rowKey)
                  : handleSelectChat(item.profileId, item.chat.id)
              }
              testID={`drawer-chat-row-${item.chat.id}`}
            >
              {({ pressed }) => (
                <View
                  style={[
                    styles.chatItem,
                    (selectionMode ? isChecked : isSelected) && styles.chatItemSelected,
                    pressed && styles.chatItemPressed,
                  ]}
                >
                  {selectionMode ? (
                    <View
                      {...decorativeAccessibilityProps}
                      style={[
                        styles.chatSelectionIndicator,
                        isChecked && styles.chatSelectionIndicatorChecked,
                      ]}
                    >
                      {isChecked ? (
                        <Ionicons
                          {...decorativeAccessibilityProps}
                          name="checkmark"
                          size={14}
                          color={theme.colors.userBubbleText}
                        />
                      ) : null}
                    </View>
                  ) : null}
                  <View style={styles.chatItemTextBlock}>
                    <Text
                      style={[
                        styles.chatTitle,
                        (selectionMode ? isChecked : isSelected) && styles.chatTitleSelected,
                      ]}
                      numberOfLines={1}
                    >
                      {item.chat.title || 'Untitled'}
                    </Text>
                    <Text style={styles.chatContext} numberOfLines={1}>
                      {contextLabel}
                    </Text>
                  </View>
                  <View style={styles.chatItemMeta}>
                    {item.chat.timestampsSynthesized ? null : (
                      <Text style={styles.chatAge}>{relativeTime(item.chat.updatedAt)}</Text>
                    )}
                    <View style={styles.chatState}>
                      <View
                        {...decorativeAccessibilityProps}
                        style={[styles.chatStateDot, rowStateDotStyle(item, styles)]}
                      />
                      <Text
                        style={[
                          styles.chatStateText,
                          item.attentionReason === 'error' && styles.chatStateTextError,
                        ]}
                        numberOfLines={1}
                      >
                        {item.stateLabel}
                      </Text>
                    </View>
                  </View>
                </View>
              )}
            </Pressable>
          </SwipeToDeleteRow>
        );
      }}
    />
  );
});

function laneDotStyle(lane: DrawerAttentionLane, styles: DrawerContentStyles) {
  if (lane === 'attention') {
    return styles.laneDotAttention;
  }
  if (lane === 'working') {
    return styles.laneDotWorking;
  }
  return styles.laneDotRecent;
}

function rowStateDotStyle(row: DrawerAttentionRow, styles: DrawerContentStyles) {
  if (row.attentionReason === 'error') {
    return styles.chatStateDotError;
  }
  if (row.lane === 'attention') {
    return styles.chatStateDotAttention;
  }
  if (row.lane === 'working') {
    return styles.chatStateDotWorking;
  }
  return styles.chatStateDotRecent;
}

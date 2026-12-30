import { useRouter } from "expo-router";
import { useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import {
  inboxEmptyText,
  inboxItemPath,
  inboxPillsOf,
  inboxRowOf,
  inboxViewAfterPill,
} from "../../src/lib/inboxModel.ts";
import { snoozedReminder } from "../../src/lib/savedItemsModel.ts";
import type { InboxSavedReminder } from "../../src/lib/wire.ts";
import {
  useInbox,
  usePush,
  useSavedItems,
  useWorkspaceActions,
  useWorkspacePart,
} from "../../src/state/AppSessionProvider.tsx";
import { inboxPart } from "../../src/state/workspaceParts.ts";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../../src/theme/tokens.ts";
import { AppText } from "../../src/ui/AppText.tsx";
import { Avatar } from "../../src/ui/Avatar.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { CardAction } from "../../src/ui/CardAction.tsx";
import { dockClearance } from "../../src/ui/FloatingDock.tsx";
import { FilterPills } from "../../src/ui/FilterPills.tsx";
import { CheckCheck, CircleCheck, Clock } from "../../src/ui/icons.ts";
import { LiveBanner } from "../../src/ui/LiveBanner.tsx";
import { UnreadMarks } from "../../src/ui/Marks.tsx";
import { RoundIconButton } from "../../src/ui/RoundIconButton.tsx";
import { useMinuteClock } from "../../src/ui/useMinuteClock.ts";
import { YouAvatarButton } from "../../src/ui/YouAvatarButton.tsx";

/**
 * The Inbox (Paper M23): mentions, replies in threads the person follows,
 * reactions to their messages, comments, replies, mentions and public
 * links on their docs, and their saved messages whose reminder fired, with
 * Complete and Snooze, newest first. One strip of pills filters by kind
 * and shows only unread; the round button marks all read. A tap opens the
 * item (a doc at its comment) and marks it read. Pull to refresh, and
 * older items load as the list scrolls.
 */
export default function Inbox() {
  const router = useRouter();
  const { colors, spacing, radii } = useTheme();
  const insets = useSafeAreaInsets();
  const workspace = useWorkspacePart(inboxPart);
  const workspaceActions = useWorkspaceActions();
  const { inbox, actions } = useInbox();
  const { saved, actions: savedActions } = useSavedItems();
  const { push, actions: pushActions } = usePush();
  const [refreshing, setRefreshing] = useState(false);
  const now = useMinuteClock();
  const viewerId = workspace.accountId ?? "";
  const nameOf = (userId: string) =>
    workspace.members.find((member) => member.userId === userId)?.name;
  const empty = inboxEmptyText(inbox.filter, inbox.unreadsOnly);
  const showPushPrompt =
    push.available && push.permission === "undetermined" && !push.promptDismissed;

  const pullToRefresh = () => {
    setRefreshing(true);
    void actions.refresh().finally(() => setRefreshing(false));
  };

  const view = { filter: inbox.filter, unreadsOnly: inbox.unreadsOnly };
  const choosePill = (key: Parameters<typeof inboxViewAfterPill>[1]) => {
    const next = inboxViewAfterPill(view, key);
    if (next.filter !== inbox.filter) {
      actions.setFilter(next.filter);
    }
    if (next.unreadsOnly !== inbox.unreadsOnly) {
      actions.setUnreadsOnly(next.unreadsOnly);
    }
  };
  const updateReminder = (
    { savedItemId, messageId }: InboxSavedReminder,
    change: Parameters<typeof savedActions.updateItem>[1],
  ) => {
    void savedActions.updateItem({ id: savedItemId, messageId }, change);
  };
  const nothingToMark = inbox.unreadCount === 0 || inbox.markingAllRead;

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { paddingHorizontal: spacing.gutter, gap: spacing.sm }]}>
        <AppText variant="display" accessibilityRole="header" style={[styles.fill, styles.title]}>
          Inbox
        </AppText>
        <RoundIconButton
          accessibilityLabel="Mark all read"
          disabled={nothingToMark}
          onPress={() => {
            void actions.markAllRead();
          }}
        >
          <CheckCheck
            size={18}
            color={nothingToMark ? colors.secondary : colors.onSurface}
            strokeWidth={iconStroke.regular}
          />
        </RoundIconButton>
        <YouAvatarButton />
      </View>

      <FilterPills
        accessibilityLabel="Show in Inbox"
        pills={inboxPillsOf(view).map((pill) => ({
          ...pill,
          onPress: () => choosePill(pill.key),
        }))}
      />

      <View
        style={{
          paddingHorizontal: spacing.gutter,
          paddingTop: spacing.xs,
          gap: spacing.sm,
        }}
      >
        <LiveBanner
          status={workspace.liveStatus}
          problem={null}
          onRetry={workspaceActions.reconnect}
        />
        {showPushPrompt ? (
          <View
            style={[
              {
                backgroundColor: colors.notice,
                borderRadius: radii.md,
                padding: spacing.md,
                gap: spacing.sm,
              },
            ]}
          >
            <AppText variant="footnote">
              Turn on notifications to hear about mentions and replies when Zeke is closed.
            </AppText>
            <View style={[styles.promptActions, { gap: spacing.lg }]}>
              <Pressable accessibilityRole="button" onPress={pushActions.dismissPrompt} hitSlop={8}>
                <AppText variant="footnote" color="secondary">
                  Not now
                </AppText>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  void pushActions.requestPermission();
                }}
                hitSlop={8}
              >
                <AppText variant="footnote" color="link" style={styles.strong}>
                  Turn on
                </AppText>
              </Pressable>
            </View>
          </View>
        ) : null}
        {inbox.problem === null ? null : (
          <Banner
            tone="offline"
            message={inbox.problem}
            actionLabel="Try again"
            onAction={pullToRefresh}
          />
        )}
        {saved.actionProblem === null ? null : (
          <Banner
            tone="problem"
            message={saved.actionProblem}
            actionLabel="Dismiss"
            onAction={savedActions.dismissProblem}
          />
        )}
      </View>

      <FlatList
        data={inbox.items}
        keyExtractor={(item) => item.itemKey}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />}
        onEndReached={() => {
          if (inbox.hasMore) {
            void actions.loadMore();
          }
        }}
        onEndReachedThreshold={0.5}
        contentContainerStyle={{
          paddingTop: spacing.xs,
          paddingBottom: dockClearance(insets.bottom, false),
        }}
        ListEmptyComponent={
          inbox.status === "ready" ? (
            <View style={[styles.empty, { padding: spacing.xl, gap: spacing.sm }]}>
              <AppText variant="headline">{empty.title}</AppText>
              <AppText color="secondary" align="center">
                {empty.body}
              </AppText>
            </View>
          ) : (
            <ActivityIndicator
              accessibilityLabel="Loading Inbox"
              color={colors.secondary}
              style={{ marginTop: spacing.xl }}
            />
          )
        }
        ListFooterComponent={
          inbox.loadingMore ? (
            <ActivityIndicator
              accessibilityLabel="Loading older items"
              color={colors.secondary}
              style={{ margin: spacing.md }}
            />
          ) : undefined
        }
        renderItem={({ item }) => {
          const row = inboxRowOf(item, { viewerId, now, nameOf });
          const path = inboxItemPath(item);
          const pressable = (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={row.accessibilityLabel}
              onPress={() => {
                void actions.markRead(item);
                router.push(path);
              }}
              style={({ pressed }) => [
                styles.row,
                {
                  paddingHorizontal: spacing.gutter,
                  paddingVertical: spacing.md,
                  gap: rowGap,
                  backgroundColor: pressed ? colors.hover : "transparent",
                },
              ]}
            >
              <Avatar
                name={row.actor?.name ?? row.place}
                tintKey={row.actor?.tintKey ?? null}
                size={rowAvatarSize}
                shape="circle"
              />
              <View style={[styles.shrink, { gap: spacing.xs }]}>
                <View style={[styles.lead, { gap: spacing.sm }]}>
                  <AppText variant="footnote" color="secondary" style={styles.shrink}>
                    {row.actor === null ? null : (
                      <AppText
                        variant="footnote"
                        style={row.unread ? styles.strong : styles.medium}
                      >{`${row.actor.name} `}</AppText>
                    )}
                    {row.action}
                  </AppText>
                  <AppText
                    variant="caption"
                    style={{ color: row.unread ? colors.onSurface : colors.secondary }}
                  >
                    {row.timeLabel}
                  </AppText>
                </View>
                {row.quote === null ? null : (
                  <AppText variant="footnote" color="secondary" numberOfLines={1}>
                    {row.quote}
                  </AppText>
                )}
                {row.excerpt === "" ? null : (
                  <View style={[styles.line, { gap: spacing.sm }]}>
                    <AppText
                      numberOfLines={3}
                      color={row.unread ? "onSurface" : "secondary"}
                      style={styles.shrink}
                    >
                      {row.excerpt}
                    </AppText>
                    <UnreadMarks unread={row.unread} mentionCount={0} />
                  </View>
                )}
                {row.excerpt === "" && row.unread ? (
                  <View style={styles.trailingMark}>
                    <UnreadMarks unread mentionCount={0} />
                  </View>
                ) : null}
                {row.detail === null || row.detail === "" ? null : (
                  <AppText variant="footnote" color="secondary" numberOfLines={1}>
                    {row.detail}
                  </AppText>
                )}
              </View>
            </Pressable>
          );
          if (item["_tag"] !== "InboxSavedReminder") {
            return pressable;
          }
          const busy = saved.busyIds.includes(item.savedItemId);
          const whose = `${row.actor?.name ?? "Unknown person"}'s message`;
          // Beside the row and not inside it, or a screen reader could not reach them.
          return (
            <View>
              {pressable}
              <View
                style={[
                  styles.actions,
                  {
                    gap: spacing.sm,
                    paddingLeft: spacing.gutter + rowAvatarSize + rowGap,
                    paddingRight: spacing.gutter,
                    paddingBottom: spacing.md,
                  },
                ]}
              >
                <CardAction
                  Glyph={CircleCheck}
                  label="Complete"
                  accessibilityLabel={`Complete ${whose}`}
                  disabled={busy}
                  onPress={() => {
                    updateReminder(item, { status: "completed" });
                  }}
                />
                <CardAction
                  Glyph={Clock}
                  label="Snooze 1h"
                  accessibilityLabel={`Snooze 1h, ${whose}`}
                  disabled={busy}
                  onPress={() => {
                    updateReminder(item, { remindAt: snoozedReminder(Date.now()) });
                  }}
                />
              </View>
            </View>
          );
        }}
      />
    </SafeAreaView>
  );
}

const rowAvatarSize = 40;
const rowGap = 14;

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { minHeight: 60, flexDirection: "row", alignItems: "center" },
  title: { fontSize: 26, lineHeight: 32 },
  trailingMark: { alignItems: "flex-end" },
  row: { minHeight: 44, flexDirection: "row", alignItems: "flex-start" },
  lead: { flexDirection: "row", alignItems: "flex-start" },
  line: { flexDirection: "row", alignItems: "flex-start" },
  actions: { flexDirection: "row", flexWrap: "wrap" },
  shrink: { flex: 1 },
  strong: { fontWeight: "600" },
  medium: { fontWeight: "500" },
  empty: { alignItems: "center", justifyContent: "center" },
  promptActions: { flexDirection: "row", justifyContent: "flex-end" },
});

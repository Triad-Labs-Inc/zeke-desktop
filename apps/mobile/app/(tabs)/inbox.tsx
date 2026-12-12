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
import { SafeAreaView } from "react-native-safe-area-context";
import {
  inboxEmptyText,
  inboxFilters,
  inboxItemPath,
  inboxRowOf,
} from "../../src/lib/inboxModel.ts";
import { useInbox, usePush, useWorkspace } from "../../src/state/AppSessionProvider.tsx";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { AppText } from "../../src/ui/AppText.tsx";
import { Avatar } from "../../src/ui/Avatar.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { Card } from "../../src/ui/Card.tsx";
import { Divider } from "../../src/ui/Divider.tsx";
import { LiveBanner } from "../../src/ui/LiveBanner.tsx";
import { UnreadMarks } from "../../src/ui/Marks.tsx";
import { SegmentedControl } from "../../src/ui/SegmentedControl.tsx";
import { SwitchRow } from "../../src/ui/SwitchRow.tsx";
import { useMinuteClock } from "../../src/ui/useMinuteClock.ts";

function ItemSeparator() {
  const { spacing } = useTheme();
  return <Divider inset={spacing.lg} />;
}

/**
 * The Inbox (Paper M23): mentions, replies in threads the person follows,
 * reactions to their messages, and comments, replies, mentions and public
 * links on their docs, newest first. Filter by kind, show only unread,
 * mark all read; a tap opens the item (a doc at its comment) and marks it
 * read. Pull to refresh, and older items load as the list scrolls.
 */
export default function Inbox() {
  const router = useRouter();
  const { colors, spacing, radii } = useTheme();
  const { workspace, actions: workspaceActions } = useWorkspace();
  const { inbox, actions } = useInbox();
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

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { paddingHorizontal: spacing.lg, gap: spacing.md }]}>
        <AppText variant="title" accessibilityRole="header" style={styles.fill}>
          Inbox
        </AppText>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Mark all read"
          accessibilityState={{ disabled: inbox.unreadCount === 0 || inbox.markingAllRead }}
          disabled={inbox.unreadCount === 0 || inbox.markingAllRead}
          onPress={() => {
            void actions.markAllRead();
          }}
          hitSlop={8}
        >
          <AppText
            variant="callout"
            color={inbox.unreadCount === 0 || inbox.markingAllRead ? "secondary" : "tertiaryInk"}
          >
            Mark all read
          </AppText>
        </Pressable>
      </View>

      <View style={{ paddingHorizontal: spacing.lg, paddingBottom: spacing.sm, gap: spacing.sm }}>
        <SegmentedControl
          accessibilityLabel="Show in Inbox"
          value={inbox.filter}
          onChange={actions.setFilter}
          options={inboxFilters}
        />
        <LiveBanner
          status={workspace.live.status}
          problem={null}
          onRetry={workspaceActions.reconnect}
        />
        {showPushPrompt ? (
          <View
            style={[
              {
                backgroundColor: colors.threadTint,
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
                <AppText variant="footnote" color="tertiaryInk" style={styles.strong}>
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
        ItemSeparatorComponent={ItemSeparator}
        ListHeaderComponent={
          <View style={{ paddingHorizontal: spacing.lg, paddingBottom: spacing.sm }}>
            <Card>
              <SwitchRow
                label="Unread only"
                value={inbox.unreadsOnly}
                onChange={actions.setUnreadsOnly}
              />
            </Card>
          </View>
        }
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
          return (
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
                  paddingHorizontal: spacing.lg,
                  paddingVertical: spacing.md,
                  gap: spacing.md,
                  backgroundColor: pressed ? colors.hover : "transparent",
                },
              ]}
            >
              <Avatar
                name={row.actor?.name ?? row.place}
                tintKey={row.actor?.tintKey ?? null}
                size={36}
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
                  <View style={[styles.line, { gap: spacing.xs }]}>
                    <AppText variant="caption" color="secondary">
                      {row.timeLabel}
                    </AppText>
                    <UnreadMarks unread={row.unread} mentionCount={0} />
                  </View>
                </View>
                {row.quote === null ? null : (
                  <AppText variant="footnote" color="secondary" numberOfLines={1}>
                    {row.quote}
                  </AppText>
                )}
                {row.excerpt === "" ? null : <AppText numberOfLines={3}>{row.excerpt}</AppText>}
                {row.detail === null || row.detail === "" ? null : (
                  <AppText variant="footnote" color="secondary" numberOfLines={1}>
                    {row.detail}
                  </AppText>
                )}
              </View>
            </Pressable>
          );
        }}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { minHeight: 52, flexDirection: "row", alignItems: "center" },
  row: { minHeight: 44, flexDirection: "row", alignItems: "flex-start" },
  lead: { flexDirection: "row", alignItems: "flex-start" },
  line: { flexDirection: "row", alignItems: "center" },
  shrink: { flex: 1 },
  strong: { fontWeight: "600" },
  medium: { fontWeight: "500" },
  empty: { alignItems: "center", justifyContent: "center" },
  promptActions: { flexDirection: "row", justifyContent: "flex-end" },
});

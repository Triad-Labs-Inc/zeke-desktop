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
import { replyCountLabel, threadPlaceLabel, threadPreviewLines } from "../lib/messageModel.ts";
import { relativeTimeLabel } from "../lib/sidebarModel.ts";
import { useThreadsList, useWorkspacePart } from "../state/AppSessionProvider.tsx";
import { threadsPart } from "../state/workspaceParts.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "../ui/AppText.tsx";
import { Banner } from "../ui/Banner.tsx";
import { Divider } from "../ui/Divider.tsx";
import { UnreadMarks } from "../ui/Marks.tsx";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { useMinuteClock } from "../ui/useMinuteClock.ts";

function ThreadSeparator() {
  const { spacing } = useTheme();
  return <Divider inset={spacing.lg} />;
}

/**
 * Threads: the threads the person follows, newest reply first,
 * with where each is, its parent and newest reply, and the ink dot for
 * one with news. Pull to refresh; tap to open the thread.
 */
export function ThreadsListView() {
  const router = useRouter();
  const { colors, spacing } = useTheme();
  const workspace = useWorkspacePart(threadsPart);
  const { threads, actions } = useThreadsList();
  const [refreshing, setRefreshing] = useState(false);
  const viewerId = workspace.accountId ?? "";
  const nameOf = (userId: string) =>
    workspace.members.find((member) => member.userId === userId)?.name;
  const now = useMinuteClock();

  const pullToRefresh = () => {
    setRefreshing(true);
    void actions.refresh().finally(() => setRefreshing(false));
  };

  return (
    <View style={styles.fill}>
      <View
        style={{
          paddingHorizontal: spacing.lg,
          paddingTop: spacing.md,
          paddingBottom: spacing.sm,
          gap: spacing.sm,
        }}
      >
        <SegmentedControl
          accessibilityLabel="Which threads"
          value={threads.unreadsOnly ? "unreads" : "all"}
          onChange={(value) => actions.setUnreadsOnly(value === "unreads")}
          options={[
            { value: "all", label: "All" },
            { value: "unreads", label: "Unreads" },
          ]}
        />
        {threads.problem === null ? null : (
          <Banner
            tone="offline"
            message={threads.problem}
            actionLabel="Try again"
            onAction={pullToRefresh}
          />
        )}
      </View>
      <FlatList
        data={threads.threads}
        keyExtractor={(item) => item.parentMessageId}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />}
        onEndReached={() => {
          void actions.loadMore();
        }}
        onEndReachedThreshold={0.5}
        ItemSeparatorComponent={ThreadSeparator}
        ListEmptyComponent={
          threads.status === "ready" ? (
            <View style={[styles.empty, { padding: spacing.xl, gap: spacing.sm }]}>
              <AppText variant="headline">
                {threads.unreadsOnly ? "You're all caught up" : "No threads yet"}
              </AppText>
              <AppText color="secondary" align="center">
                {threads.unreadsOnly
                  ? "Threads with new replies show here."
                  : "Threads you start, reply to, or follow show here."}
              </AppText>
            </View>
          ) : (
            <ActivityIndicator
              accessibilityLabel="Loading threads"
              color={colors.secondary}
              style={{ marginTop: spacing.xl }}
            />
          )
        }
        ListFooterComponent={
          threads.loadingMore ? (
            <ActivityIndicator color={colors.secondary} style={{ margin: spacing.md }} />
          ) : undefined
        }
        renderItem={({ item }) => {
          const lines = threadPreviewLines(item, nameOf);
          const placeLabel = threadPlaceLabel(item, viewerId);
          return (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Thread in ${placeLabel}, ${lines.parentAuthor}: ${lines.parent}. ${replyCountLabel(item.replyCount)}${item.hasNew ? ", new replies" : ""}`}
              onPress={() => {
                actions.markOpened(item.parentMessageId);
                router.push(
                  `/channel/${encodeURIComponent(item.channelId)}/thread/${encodeURIComponent(item.parentMessageId)}`,
                );
              }}
              style={({ pressed }) => ({
                paddingHorizontal: spacing.lg,
                paddingVertical: spacing.md,
                gap: spacing.xs,
                backgroundColor: pressed ? colors.hover : "transparent",
              })}
            >
              <View style={[styles.line, { gap: spacing.sm }]}>
                <AppText
                  variant="caption"
                  color="secondary"
                  numberOfLines={1}
                  style={styles.shrink}
                >
                  {placeLabel}
                </AppText>
                <AppText variant="caption" color="secondary">
                  {relativeTimeLabel(Date.parse(item.lastReplyAt), now)}
                </AppText>
                <UnreadMarks unread={item.hasNew} mentionCount={0} />
              </View>
              <AppText variant="callout" numberOfLines={2}>
                {`${lines.parentAuthor}: ${lines.parent}`}
              </AppText>
              {lines.latest === null ? null : (
                <AppText variant="footnote" color="secondary" numberOfLines={1}>
                  {lines.latest}
                </AppText>
              )}
              <AppText variant="caption" color="onSurface">
                {replyCountLabel(item.replyCount)}
              </AppText>
            </Pressable>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  line: { flexDirection: "row", alignItems: "center" },
  shrink: { flex: 1 },
  empty: { alignItems: "center", justifyContent: "center" },
});

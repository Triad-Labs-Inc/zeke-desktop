import { type InboxFilter, inboxFilterLabels, inboxFilterValues } from "@zeke/shared/inboxFilters";
import { useRouter } from "expo-router";
import { useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  chatPathOf,
  inboxAccessibilityLabel,
  inboxEmptyCopy,
  inboxRowOf,
  inboxTargetOf,
} from "../../src/lib/inboxModel.ts";
import { relativeTimeLabel } from "../../src/lib/sidebarModel.ts";
import type { InboxItem } from "../../src/lib/wire.ts";
import { useInbox, usePush, useWorkspace } from "../../src/state/AppSessionProvider.tsx";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { AppText } from "../../src/ui/AppText.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { Divider } from "../../src/ui/Divider.tsx";
import { UnreadMarks } from "../../src/ui/Marks.tsx";
import { useMinuteClock } from "../../src/ui/useMinuteClock.ts";

function Separator() {
  const { spacing } = useTheme();
  return <Divider inset={spacing.lg} />;
}

/** A round, quiet choice in the Inbox's header row. */
function Pill({
  label,
  selected,
  onPress,
  accessibilityRole = "tab",
}: {
  readonly label: string;
  readonly selected: boolean;
  readonly onPress: () => void;
  readonly accessibilityRole?: "tab" | "switch";
}) {
  const { colors, spacing } = useTheme();
  return (
    <Pressable
      accessibilityRole={accessibilityRole}
      accessibilityLabel={label}
      accessibilityState={accessibilityRole === "switch" ? { checked: selected } : { selected }}
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => [
        styles.pill,
        {
          paddingHorizontal: spacing.md,
          paddingVertical: spacing.xs,
          borderColor: selected ? colors.onSurface : colors.border,
          backgroundColor: selected ? colors.onSurface : pressed ? colors.hover : colors.surface,
        },
      ]}
    >
      <AppText variant="footnote" style={{ color: selected ? colors.surface : colors.onSurface }}>
        {label}
      </AppText>
    </Pressable>
  );
}

/**
 * The Inbox: mentions, replies in followed threads, and reactions to the
 * person's messages, newest first. A tap marks the item read and opens its
 * channel or thread; "Mark all read" clears the whole Inbox.
 */
export default function Inbox() {
  const router = useRouter();
  const { colors, spacing } = useTheme();
  const { workspace } = useWorkspace();
  const { inbox, actions } = useInbox();
  const { push, actions: pushActions } = usePush();
  const [offerDismissed, setOfferDismissed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const now = useMinuteClock();
  const viewerId = workspace.accountId ?? "";
  const nameOf = (userId: string) =>
    workspace.members.find((member) => member.userId === userId)?.name;

  const pullToRefresh = () => {
    setRefreshing(true);
    void actions.refresh().finally(() => setRefreshing(false));
  };

  const markRead = (item: InboxItem) => {
    void actions.markRead(item.itemKey).then((done) => {
      if (!done.ok) {
        setProblem(done.problem);
      }
    });
  };

  const open = (item: InboxItem) => {
    markRead(item);
    router.push(chatPathOf(inboxTargetOf(item)));
  };

  const markAll = () => {
    void actions.markAllRead().then((done) => setProblem(done.ok ? null : done.problem));
  };

  const empty = inboxEmptyCopy(inbox.filter, inbox.unreadsOnly);

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { paddingHorizontal: spacing.lg, gap: spacing.md }]}>
        <AppText variant="title" style={styles.fill}>
          Inbox
        </AppText>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Mark all read"
          accessibilityState={{ disabled: inbox.unreadCount === 0, busy: inbox.markingAll }}
          disabled={inbox.unreadCount === 0 || inbox.markingAll}
          onPress={markAll}
          hitSlop={12}
        >
          {inbox.markingAll ? (
            <ActivityIndicator color={colors.secondary} />
          ) : (
            <AppText
              variant="callout"
              color={inbox.unreadCount === 0 ? "secondary" : "onSurface"}
              style={inbox.unreadCount === 0 ? styles.dim : null}
            >
              Mark all read
            </AppText>
          )}
        </Pressable>
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.pills}
        contentContainerStyle={{
          paddingHorizontal: spacing.lg,
          paddingBottom: spacing.sm,
          gap: spacing.sm,
          alignItems: "center",
        }}
      >
        <View accessibilityRole="tablist" style={[styles.tabGroup, { gap: spacing.sm }]}>
          {inboxFilterValues.map((filter: InboxFilter) => (
            <Pill
              key={filter}
              label={inboxFilterLabels[filter]}
              selected={inbox.filter === filter}
              onPress={() => actions.setFilter(filter)}
            />
          ))}
        </View>
        <Pill
          label="Unread only"
          accessibilityRole="switch"
          selected={inbox.unreadsOnly}
          onPress={() => actions.setUnreadsOnly(!inbox.unreadsOnly)}
        />
      </ScrollView>

      <View style={{ paddingHorizontal: spacing.lg, gap: spacing.sm }}>
        {push.permission === "undetermined" && !offerDismissed ? (
          <View
            style={[
              styles.pushOffer,
              {
                backgroundColor: colors.surface,
                borderColor: colors.border,
                padding: spacing.md,
                gap: spacing.sm,
              },
            ]}
          >
            <AppText variant="footnote">
              Get a notification on this iPhone when someone mentions you or replies.
            </AppText>
            <View style={[styles.line, { gap: spacing.md }]}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: push.enabling, busy: push.enabling }}
                disabled={push.enabling}
                onPress={() => {
                  void pushActions.enablePush().then((done) => {
                    if (done.ok) {
                      setOfferDismissed(true);
                    } else {
                      setProblem(done.problem);
                    }
                  });
                }}
                hitSlop={8}
              >
                <AppText variant="footnote" color="tertiaryInk" style={styles.strong}>
                  {push.enabling ? "Turning on…" : "Turn on"}
                </AppText>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: push.enabling }}
                disabled={push.enabling}
                onPress={() => setOfferDismissed(true)}
                hitSlop={8}
              >
                <AppText variant="footnote" color="secondary">
                  Not now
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
        {problem === null ? null : (
          <Banner
            tone="problem"
            message={problem}
            actionLabel="Dismiss"
            onAction={() => setProblem(null)}
          />
        )}
      </View>

      <FlatList
        data={inbox.items}
        keyExtractor={(item) => item.itemKey}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />}
        onEndReached={() => {
          void actions.loadMore();
        }}
        onEndReachedThreshold={0.5}
        ItemSeparatorComponent={Separator}
        contentContainerStyle={inbox.items.length === 0 ? styles.grow : undefined}
        ListEmptyComponent={
          inbox.status === "ready" ? (
            <View style={[styles.empty, { padding: spacing.xl, gap: spacing.sm }]}>
              <AppText variant="headline" align="center">
                {empty.title}
              </AppText>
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
            <ActivityIndicator color={colors.secondary} style={{ margin: spacing.md }} />
          ) : undefined
        }
        renderItem={({ item }) => {
          const row = inboxRowOf(item, viewerId, nameOf);
          const time = relativeTimeLabel(row.activityAt, now);
          return (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={inboxAccessibilityLabel(row, time)}
              accessibilityHint={
                row.kind === "thread" || item.parentMessageId !== null
                  ? "Opens the thread"
                  : "Opens the conversation"
              }
              accessibilityActions={row.unread ? [{ name: "markRead", label: "Mark as read" }] : []}
              onAccessibilityAction={(event) => {
                if (event.nativeEvent.actionName === "markRead") {
                  markRead(item);
                }
              }}
              onPress={() => open(item)}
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
              <View style={styles.orb}>
                <UnreadMarks unread={row.unread} mentionCount={0} />
              </View>
              <View style={[styles.fill, { gap: spacing.xs }]}>
                <View style={[styles.line, { gap: spacing.sm }]}>
                  <AppText
                    variant="caption"
                    color="secondary"
                    numberOfLines={1}
                    style={styles.fill}
                  >
                    {row.place}
                  </AppText>
                  <AppText variant="caption" color="secondary">
                    {time}
                  </AppText>
                </View>
                <AppText
                  variant="callout"
                  numberOfLines={1}
                  style={row.unread ? styles.strong : null}
                >
                  {row.headline}
                </AppText>
                {row.emojis === null ? null : <AppText variant="callout">{row.emojis}</AppText>}
                {row.excerpt === "" ? null : (
                  <AppText
                    variant="footnote"
                    color={row.unread ? "onSurface" : "secondary"}
                    numberOfLines={2}
                  >
                    {row.excerpt}
                  </AppText>
                )}
                {row.context === null ? null : (
                  <AppText variant="caption" color="tertiaryInk" numberOfLines={1}>
                    {row.context}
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
  grow: { flexGrow: 1 },
  header: { minHeight: 52, flexDirection: "row", alignItems: "center" },
  pills: { flexGrow: 0 },
  tabGroup: { flexDirection: "row", alignItems: "center" },
  pushOffer: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12 },
  pill: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 999 },
  empty: { flex: 1, alignItems: "center", justifyContent: "center" },
  row: { flexDirection: "row", alignItems: "flex-start" },
  orb: { width: 10, paddingTop: 6, alignItems: "center" },
  line: { flexDirection: "row", alignItems: "center" },
  strong: { fontWeight: "600" },
  dim: { opacity: 0.6 },
});

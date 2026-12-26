import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  BackHandler,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  View,
} from "react-native";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import { SafeAreaView } from "react-native-safe-area-context";
import type { SavedItemChange } from "../src/lib/apiClient.ts";
import { authorTintKeyOf } from "../src/lib/messageModel.ts";
import {
  type SavedActionKey,
  savedActionsOf,
  savedEmptyText,
  savedRowOf,
  type SavedRowView,
  savedTabOptions,
  snoozedReminder,
} from "../src/lib/savedItemsModel.ts";
import { messageJumpPath } from "../src/lib/searchModel.ts";
import type { SavedItem } from "../src/lib/wire.ts";
import { RemindMeSheet } from "../src/screens/RemindMeSheet.tsx";
import { useSavedItems, useWorkspace } from "../src/state/AppSessionProvider.tsx";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { showActionMenu } from "../src/ui/actionMenu.ts";
import { AppText } from "../src/ui/AppText.tsx";
import { Avatar } from "../src/ui/Avatar.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Button } from "../src/ui/Button.tsx";
import { Chip } from "../src/ui/Chip.tsx";
import { ScreenHeader } from "../src/ui/ScreenHeader.tsx";
import { SegmentedControl } from "../src/ui/SegmentedControl.tsx";
import { useMinuteClock } from "../src/ui/useMinuteClock.ts";

/** What `action` changes of the item; `null` for one that asks first or removes it. */
const changeOf = (action: SavedActionKey): SavedItemChange | null => {
  switch (action) {
    case "complete":
      return { status: "completed" };
    case "reopen":
      return { status: "in_progress" };
    case "archive":
      return { status: "archived" };
    case "snooze":
      return { remindAt: snoozedReminder(Date.now()) };
    case "clear":
      return { remindAt: null };
    default:
      return null;
  }
};

/**
 * Saved: the messages the person saved, by status (In progress, Completed,
 * Archived), due reminders first, with a Reminders pill that keeps only
 * those with one. A row says who, where, the words and its reminder; a tap
 * opens the message, a swipe left completes (or reopens) it, and pressing
 * and holding offers the rest. The route keeps the list's first name,
 * `/later`, so links to it from before still open.
 */
export default function SavedScreen() {
  const router = useRouter();
  const { colors, spacing } = useTheme();
  const { workspace } = useWorkspace();
  const { saved, actions } = useSavedItems();
  const now = useMinuteClock();
  const [refreshing, setRefreshing] = useState(false);
  const [reminding, setReminding] = useState<SavedItem | null>(null);
  const viewerId = workspace.accountId ?? "";

  // The list is read while it shows, and kept up to date until it goes.
  useFocusEffect(useCallback(() => actions.open(), [actions]));

  // Opened by a link with nothing under it, Android's own Back goes Home too.
  useFocusEffect(
    useCallback(() => {
      const listening = BackHandler.addEventListener("hardwareBackPress", () => {
        if (router.canGoBack()) {
          return false;
        }
        router.replace("/home");
        return true;
      });
      return () => listening.remove();
    }, [router]),
  );

  const memberNames = useMemo(
    () => new Map(workspace.members.map((member) => [member.userId, member.name])),
    [workspace.members],
  );
  const rows = useMemo(() => {
    const context = { viewerId, now, nameOf: (userId: string) => memberNames.get(userId) };
    return new Map(saved.items.map((item) => [item.id, savedRowOf(item, context)]));
  }, [saved.items, viewerId, now, memberNames]);

  // Guarded on `saved.loadingMore` (set synchronously by the controller), so
  // switching tabs never leaves a stale local ref blocking the new tab.
  const loadMore = () => {
    if (saved.loadingMore || !saved.hasMore) {
      return;
    }
    void actions.loadMore();
  };

  const pullToRefresh = () => {
    setRefreshing(true);
    void actions.refresh().finally(() => setRefreshing(false));
  };

  const run = (item: SavedItem, action: SavedActionKey) => {
    const change = changeOf(action);
    if (change !== null) {
      void actions.updateItem(item, change);
    } else if (action === "remind") {
      setReminding(item);
    } else {
      void actions.removeItem(item);
    }
  };

  const empty = savedEmptyText(saved.filter, saved.remindersOnly);

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <ScreenHeader
        title="Saved"
        variant="shell"
        fallback="/home"
        trailing={
          <Chip
            label="Reminders"
            selected={saved.remindersOnly}
            tone="thread"
            accessibilityLabel={
              saved.remindersOnly ? "Showing only items with reminders" : "Show only reminders"
            }
            onPress={() => actions.setRemindersOnly(!saved.remindersOnly)}
          />
        }
      />
      <View style={{ paddingHorizontal: spacing.gutter, paddingBottom: 14, gap: spacing.sm }}>
        <SegmentedControl
          roomy
          accessibilityLabel="Which saved messages"
          value={saved.filter}
          onChange={actions.setFilter}
          options={savedTabOptions(saved.counts)}
        />
        {saved.problem === null ? null : (
          <Banner
            tone="offline"
            message={saved.problem}
            actionLabel="Try again"
            onAction={pullToRefresh}
          />
        )}
        {saved.actionProblem === null ? null : (
          <Banner
            tone="problem"
            message={saved.actionProblem}
            actionLabel="Dismiss"
            onAction={actions.dismissProblem}
          />
        )}
      </View>
      <FlatList
        data={saved.items}
        keyExtractor={(item) => item.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />}
        onEndReached={loadMore}
        onEndReachedThreshold={0.5}
        contentContainerStyle={{ paddingBottom: spacing.xl }}
        renderItem={({ item }) => {
          const row = rows.get(item.id);
          return row === undefined ? null : (
            <SavedRow
              item={item}
              row={row}
              busy={saved.busyIds.includes(item.id)}
              onOpen={() => router.push(messageJumpPath(item))}
              onAction={(action) => run(item, action)}
            />
          );
        }}
        ListEmptyComponent={
          saved.status !== "ready" ? (
            <ActivityIndicator
              accessibilityLabel="Loading saved messages"
              color={colors.secondary}
              style={{ marginTop: spacing.xl }}
            />
          ) : saved.problem !== null ? undefined : (
            // Not read, as offline, is not empty: the banner says why instead.
            <View style={[styles.center, { padding: spacing.xl, gap: spacing.sm }]}>
              <AppText variant="headline" align="center">
                {empty.title}
              </AppText>
              <AppText color="secondary" align="center">
                {empty.body}
              </AppText>
            </View>
          )
        }
        ListFooterComponent={
          saved.hasMore ? (
            <View style={{ paddingHorizontal: spacing.gutter, paddingTop: spacing.md }}>
              <Button
                label="Show more"
                variant="secondary"
                busy={saved.loadingMore}
                onPress={loadMore}
              />
            </View>
          ) : undefined
        }
      />
      <RemindMeSheet
        visible={reminding !== null}
        {...(reminding === null ? {} : { subtitle: rows.get(reminding.id)?.title ?? "" })}
        now={Date.now}
        onClose={() => setReminding(null)}
        onPick={(remindAt) => {
          if (reminding !== null) {
            void actions.updateItem(reminding, { remindAt });
          }
        }}
        {...(reminding !== null && reminding.remindAt !== null
          ? {
              onRemove: () => {
                void actions.updateItem(reminding, { remindAt: null });
              },
            }
          : {})}
      />
    </SafeAreaView>
  );
}

function SavedRow({
  item,
  row,
  busy,
  onOpen,
  onAction,
}: {
  readonly item: SavedItem;
  readonly row: SavedRowView;
  readonly busy: boolean;
  readonly onOpen: () => void;
  readonly onAction: (action: SavedActionKey) => void;
}) {
  const { colors, spacing } = useTheme();
  const swipeable = useRef<SwipeableMethods>(null);
  const offered = savedActionsOf(item);
  const [main] = offered;
  const overdue = row.reminder?.tone === "overdue";
  return (
    <ReanimatedSwipeable
      ref={swipeable}
      friction={2}
      rightThreshold={48}
      enabled={!busy}
      renderRightActions={() =>
        main === undefined ? null : (
          // A screen reader has it among the row's own actions.
          <Pressable
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            onPress={() => {
              swipeable.current?.close();
              onAction(main.key);
            }}
            style={[
              styles.swiped,
              { backgroundColor: colors.secondary, paddingHorizontal: spacing.xl },
            ]}
          >
            <AppText variant="callout" style={{ color: colors.primaryForeground }}>
              {main.label}
            </AppText>
          </Pressable>
        )
      }
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={row.accessibilityLabel}
        accessibilityHint="Opens the message. Press and hold for more"
        accessibilityState={{ busy }}
        accessibilityActions={busy ? [] : offered.map(({ key, label }) => ({ name: key, label }))}
        onAccessibilityAction={(event) => {
          const action = offered.find(({ key }) => key === event.nativeEvent.actionName);
          if (action !== undefined) {
            onAction(action.key);
          }
        }}
        onPress={onOpen}
        onLongPress={() => {
          if (!busy) {
            showActionMenu(
              row.title,
              offered.map(({ key, label }) => ({
                label,
                ...(key === "remove" ? { destructive: true } : {}),
                onPress: () => onAction(key),
              })),
            );
          }
        }}
        style={({ pressed }) => [
          styles.row,
          {
            paddingHorizontal: spacing.gutter,
            borderTopColor: colors.border,
            backgroundColor: pressed ? colors.hover : colors.surfacePaper,
          },
        ]}
      >
        <View style={[styles.line, { opacity: busy ? 0.6 : 1 }]}>
          <Avatar name={row.author} tintKey={authorTintKeyOf(item)} size={38} shape="circle" />
          <View style={styles.words}>
            <AppText variant="footnote" color="secondary">
              <AppText style={styles.author}>{row.author}</AppText>
              {` ${row.place}`}
            </AppText>
            {row.excerpt === "" ? null : (
              <AppText variant="callout" numberOfLines={3} style={styles.excerpt}>
                {row.excerpt}
              </AppText>
            )}
            {row.reminder === null ? null : (
              <View
                style={[
                  styles.reminder,
                  { backgroundColor: overdue ? colors.removedSurface : colors.selected },
                ]}
              >
                <AppText variant="caption" color={overdue ? "problem" : "onSurface"}>
                  {row.reminder.label}
                </AppText>
              </View>
            )}
          </View>
        </View>
      </Pressable>
    </ReanimatedSwipeable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { alignItems: "center", justifyContent: "center" },
  row: { paddingVertical: 16, borderTopWidth: StyleSheet.hairlineWidth },
  line: { flexDirection: "row", alignItems: "flex-start", gap: 14 },
  words: { flex: 1, gap: 3 },
  author: { fontWeight: "600" },
  excerpt: { fontWeight: "400", lineHeight: 21 },
  reminder: {
    alignSelf: "flex-start",
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  swiped: { justifyContent: "center", alignItems: "center" },
});

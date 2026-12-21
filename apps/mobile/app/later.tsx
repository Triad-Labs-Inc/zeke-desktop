import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  SectionList,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { authorTintKeyOf } from "../src/lib/messageModel.ts";
import {
  type LaterCardView,
  laterCardOf,
  laterEmptyText,
  type LaterSection,
  laterSectionsOf,
  laterTabOptions,
  snoozedReminder,
} from "../src/lib/savedItemsModel.ts";
import { messageJumpPath } from "../src/lib/searchModel.ts";
import type { SavedItem } from "../src/lib/wire.ts";
import { RemindMeSheet } from "../src/screens/RemindMeSheet.tsx";
import { useSavedItems, useWorkspace } from "../src/state/AppSessionProvider.tsx";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../src/theme/tokens.ts";
import { AppText } from "../src/ui/AppText.tsx";
import { Avatar } from "../src/ui/Avatar.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Button } from "../src/ui/Button.tsx";
import { Chip } from "../src/ui/Chip.tsx";
import {
  AlarmClock,
  Archive,
  ArrowRight,
  CircleCheck,
  Clock,
  type Icon,
  RotateCcw,
  Trash2,
  X,
} from "../src/ui/icons.ts";
import { ScreenHeader } from "../src/ui/ScreenHeader.tsx";
import { SegmentedControl } from "../src/ui/SegmentedControl.tsx";
import { useMinuteClock } from "../src/ui/useMinuteClock.ts";

/**
 * Later (Paper M4 and M5): the messages the person saved, by status (In
 * progress, Archived, Completed), with a Reminders pill that keeps only
 * those with a reminder. In progress shows "Due & upcoming" above "Saved".
 * Each card says where and when its message is, its reminder, its author
 * and words, and offers Done (or Reopen), Remind, Snooze and Clear for a
 * reminder, Archive and Remove; a tap (or Jump) opens the message.
 */
export default function LaterScreen() {
  const router = useRouter();
  const { colors, spacing } = useTheme();
  const { workspace } = useWorkspace();
  const { saved, actions } = useSavedItems();
  const now = useMinuteClock();
  const [refreshing, setRefreshing] = useState(false);
  const [reminding, setReminding] = useState<SavedItem | null>(null);
  const viewerId = workspace.accountId ?? "";

  // The list is read while Later shows, and kept up to date until it goes.
  useFocusEffect(useCallback(() => actions.open(), [actions]));

  const memberNames = useMemo(
    () => new Map(workspace.members.map((member) => [member.userId, member.name])),
    [workspace.members],
  );
  const sections = useMemo(
    () => laterSectionsOf(saved.items, saved.filter),
    [saved.items, saved.filter],
  );
  const cards = useMemo(() => {
    const context = { viewerId, now, nameOf: (userId: string) => memberNames.get(userId) };
    return new Map(saved.items.map((item) => [item.id, laterCardOf(item, context)]));
  }, [saved.items, viewerId, now, memberNames]);

  // A list that reads the next page once: `onEndReached` may fire again while it loads.
  const loadingMore = useRef(false);
  const loadMore = () => {
    if (loadingMore.current || !saved.hasMore) {
      return;
    }
    loadingMore.current = true;
    void actions.loadMore().finally(() => {
      loadingMore.current = false;
    });
  };

  const pullToRefresh = () => {
    setRefreshing(true);
    void actions.refresh().finally(() => setRefreshing(false));
  };

  const open = (item: SavedItem) =>
    router.push(
      messageJumpPath({
        channelId: item.channelId,
        messageId: item.messageId,
        parentMessageId: item.parentMessageId,
        sequence: item.sequence,
      }),
    );

  const empty = laterEmptyText(saved.filter, saved.remindersOnly);

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <ScreenHeader
        title="Later"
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
      <View
        style={{
          paddingHorizontal: spacing.lg,
          paddingTop: spacing.md,
          paddingBottom: spacing.sm,
          gap: spacing.sm,
        }}
      >
        <SegmentedControl
          accessibilityLabel="Which saved items"
          value={saved.filter}
          onChange={actions.setFilter}
          options={laterTabOptions(saved.counts)}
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
      <SectionList<SavedItem, LaterSection>
        sections={sections}
        keyExtractor={(item) => item.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />}
        onEndReached={loadMore}
        onEndReachedThreshold={0.5}
        stickySectionHeadersEnabled={false}
        contentContainerStyle={{
          paddingHorizontal: spacing.lg,
          paddingBottom: spacing.xl,
          gap: spacing.md,
        }}
        renderSectionHeader={({ section }) =>
          section.title === null ? null : (
            <AppText
              variant="label"
              color="secondary"
              accessibilityRole="header"
              style={[styles.upper, { paddingTop: spacing.md, paddingBottom: spacing.xs }]}
            >
              {section.title}
            </AppText>
          )
        }
        renderItem={({ item }) => {
          const card = cards.get(item.id);
          return card === undefined ? null : (
            <LaterCard
              item={item}
              card={card}
              busy={saved.busyIds.includes(item.id)}
              onOpen={() => open(item)}
              onDone={() => {
                void actions.updateItem(item, { status: "completed" });
              }}
              onReopen={() => {
                void actions.updateItem(item, { status: "in_progress" });
              }}
              onArchive={() => {
                void actions.updateItem(item, { status: "archived" });
              }}
              onRemove={() => {
                void actions.removeItem(item);
              }}
              onRemind={() => setReminding(item)}
              onSnooze={() => {
                void actions.updateItem(item, { remindAt: snoozedReminder(Date.now()) });
              }}
              onClear={() => {
                void actions.updateItem(item, { remindAt: null });
              }}
            />
          );
        }}
        ListEmptyComponent={
          saved.status === "ready" ? (
            <View style={[styles.center, { padding: spacing.xl, gap: spacing.sm }]}>
              <AppText variant="headline" align="center">
                {empty.title}
              </AppText>
              <AppText color="secondary" align="center">
                {empty.body}
              </AppText>
            </View>
          ) : (
            <ActivityIndicator
              accessibilityLabel="Loading saved items"
              color={colors.secondary}
              style={{ marginTop: spacing.xl }}
            />
          )
        }
        ListFooterComponent={
          saved.hasMore ? (
            <View style={{ paddingTop: spacing.sm }}>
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
        {...(reminding === null ? {} : { subtitle: cards.get(reminding.id)?.place ?? "" })}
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

function LaterCard({
  item,
  card,
  busy,
  onOpen,
  onDone,
  onReopen,
  onArchive,
  onRemove,
  onRemind,
  onSnooze,
  onClear,
}: {
  readonly item: SavedItem;
  readonly card: LaterCardView;
  readonly busy: boolean;
  readonly onOpen: () => void;
  readonly onDone: () => void;
  readonly onReopen: () => void;
  readonly onArchive: () => void;
  readonly onRemove: () => void;
  readonly onRemind: () => void;
  readonly onSnooze: () => void;
  readonly onClear: () => void;
}) {
  const { colors, spacing } = useTheme();
  const inProgress = item.status === "in_progress";
  const reminder = card.reminder;
  const overdue = reminder?.tone === "overdue";
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: colors.surface,
          borderColor: colors.border,
          padding: spacing.md,
          gap: spacing.sm,
          opacity: busy ? 0.6 : 1,
        },
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={card.accessibilityLabel}
        accessibilityHint="Opens the message"
        onPress={onOpen}
        style={{ gap: spacing.sm }}
      >
        <View style={[styles.row, { gap: spacing.sm }]}>
          <AppText variant="caption" color="secondary" numberOfLines={1} style={styles.shrink}>
            {`${card.place} · ${card.timeLabel}`}
          </AppText>
          {reminder === null ? null : (
            <View
              style={[
                styles.reminderPill,
                {
                  gap: spacing.xs,
                  backgroundColor: overdue ? colors.removedSurface : colors.threadTint,
                },
              ]}
            >
              <AlarmClock
                size={12}
                color={overdue ? colors.problem : colors.tertiaryInk}
                strokeWidth={iconStroke.regular}
              />
              <AppText variant="caption" color={overdue ? "problem" : "tertiaryInk"}>
                {reminder.label}
              </AppText>
            </View>
          )}
        </View>
        <View style={[styles.row, { gap: spacing.sm }]}>
          <Avatar name={card.author} tintKey={authorTintKeyOf(item)} size={24} shape="circle" />
          <AppText variant="footnote" numberOfLines={1} style={[styles.bold, styles.shrink]}>
            {card.author}
          </AppText>
        </View>
        {card.excerpt === "" ? null : (
          <AppText variant="callout" numberOfLines={3}>
            {card.excerpt}
          </AppText>
        )}
        {card.notes === "" ? null : (
          <AppText variant="caption" color="secondary">
            {card.notes}
          </AppText>
        )}
      </Pressable>
      <View
        style={[
          styles.actions,
          { gap: spacing.sm, paddingTop: spacing.sm, borderTopColor: colors.border },
        ]}
      >
        {inProgress ? (
          <CardAction Glyph={CircleCheck} label="Done" disabled={busy} onPress={onDone} />
        ) : (
          <CardAction
            Glyph={RotateCcw}
            label={item.status === "archived" ? "Move to In progress" : "Reopen"}
            disabled={busy}
            onPress={onReopen}
          />
        )}
        {inProgress ? (
          <CardAction Glyph={AlarmClock} label="Remind" disabled={busy} onPress={onRemind} />
        ) : null}
        {inProgress && reminder !== null ? (
          <>
            <CardAction Glyph={Clock} label="Snooze 1h" disabled={busy} onPress={onSnooze} />
            <CardAction
              Glyph={X}
              label="Clear"
              accessibilityLabel="Clear reminder"
              disabled={busy}
              onPress={onClear}
            />
          </>
        ) : null}
        {item.status === "archived" ? null : (
          <CardAction Glyph={Archive} label="Archive" disabled={busy} onPress={onArchive} />
        )}
        <CardAction
          Glyph={Trash2}
          label="Remove"
          accessibilityLabel="Remove from Later"
          disabled={busy}
          onPress={onRemove}
        />
        <CardAction Glyph={ArrowRight} label="Jump" trailing onPress={onOpen} />
      </View>
    </View>
  );
}

function CardAction({
  Glyph,
  label,
  accessibilityLabel,
  trailing = false,
  disabled = false,
  onPress,
}: {
  readonly Glyph: Icon;
  readonly label: string;
  readonly accessibilityLabel?: string;
  /** The icon after the words, as "Jump →". */
  readonly trailing?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const { colors, spacing } = useTheme();
  const glyph = <Glyph size={14} color={colors.secondary} strokeWidth={iconStroke.regular} />;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => [
        styles.pill,
        {
          gap: spacing.xs,
          borderColor: colors.border,
          backgroundColor: pressed ? colors.hover : colors.surfacePaper,
        },
      ]}
    >
      {trailing ? null : glyph}
      <AppText variant="footnote">{label}</AppText>
      {trailing ? glyph : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { alignItems: "center", justifyContent: "center" },
  upper: { textTransform: "uppercase" },
  card: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth },
  row: { flexDirection: "row", alignItems: "center" },
  shrink: { flexShrink: 1, flexGrow: 1 },
  bold: { fontWeight: "600" },
  reminderPill: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 10,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 30,
    paddingHorizontal: 10,
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
});

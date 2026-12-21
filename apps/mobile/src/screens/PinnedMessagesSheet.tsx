import { useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { authorTintKeyOf } from "../lib/messageModel.ts";
import {
  pinnedAuthorLine,
  pinnedExcerpt,
  pinnedLine,
  pinnedSheetSubtitle,
} from "../lib/pinsModel.ts";
import type { PinnedMessageItem } from "../lib/wire.ts";
import { useChannelPins } from "../state/useChat.ts";
import type { ActionResult } from "../state/workspaceController.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Avatar } from "../ui/Avatar.tsx";
import { Banner } from "../ui/Banner.tsx";
import { Button } from "../ui/Button.tsx";
import { CompactSheet } from "../ui/CompactSheet.tsx";
import { ArrowRight, Bookmark, BookmarkCheck, Pin, PinOff } from "../ui/icons.ts";

/**
 * A channel's Pinned sheet (Paper M3), opened from the "N pinned" bar under
 * its header: its pins, newest pin first, each on a card with who pinned
 * it and when, its author, time and words (or its doc's title, or its
 * files), and Jump to message, Save and Unpin. Read while it shows, and
 * again when the room says the channel's pins changed.
 */
export function PinnedMessagesSheet({
  visible,
  channelId,
  placeName,
  canUnpin,
  now,
  nameOf,
  onClose,
  onDismiss,
  onJump,
  onUnpin,
  onToggleSaved,
}: {
  readonly visible: boolean;
  readonly channelId: string;
  /** "#design", or a conversation's title. */
  readonly placeName: string;
  /** `canUnpinMessage` for the person here. */
  readonly canUnpin: boolean;
  readonly now: number;
  readonly nameOf: (userId: string) => string | undefined;
  readonly onClose: () => void;
  readonly onDismiss?: () => void;
  /** Closes the sheet and opens the message: in the channel, or its reply in the thread. */
  readonly onJump: (item: PinnedMessageItem) => void;
  /** Answers the channel's count of shown pins after the unpin. */
  readonly onUnpin: (item: PinnedMessageItem) => Promise<ActionResult<number>>;
  readonly onToggleSaved: (item: PinnedMessageItem) => Promise<ActionResult>;
}) {
  const { colors, spacing } = useTheme();
  const { pins, actions } = useChannelPins(channelId, visible);
  const [busy, setBusy] = useState<ReadonlyArray<string>>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [wasVisible, setWasVisible] = useState(visible);
  if (visible !== wasVisible) {
    setWasVisible(visible);
    if (visible) {
      setProblem(null);
    }
  }

  const run = (id: string, work: () => Promise<ActionResult<unknown>>) => {
    if (busy.includes(id)) {
      return;
    }
    setBusy((ids) => [...ids, id]);
    setProblem(null);
    void work().then((done) => {
      setBusy((ids) => ids.filter((each) => each !== id));
      if (!done.ok) {
        setProblem(done.problem);
      }
    });
  };

  const unpin = (item: PinnedMessageItem) =>
    run(item.id, async () => {
      const done = await onUnpin(item);
      if (done.ok) {
        actions.unpinned(item.id, done.value);
      }
      return done;
    });

  const count = pins.status === "ready" ? pins.totalCount : pins.items.length;

  return (
    <CompactSheet
      visible={visible}
      title="Pinned"
      subtitle={pinnedSheetSubtitle(placeName, count)}
      onClose={onClose}
      {...(onDismiss === undefined ? {} : { onDismiss })}
    >
      {problem === null ? null : (
        <Banner
          tone="problem"
          message={problem}
          actionLabel="Dismiss"
          onAction={() => setProblem(null)}
        />
      )}
      {pins.status === "error" ? (
        <View style={[styles.center, { gap: spacing.md, paddingVertical: spacing.xl }]}>
          <AppText color="secondary" align="center">
            {pins.problem ?? "Zeke couldn't load the pinned messages."}
          </AppText>
          <Button
            label="Try again"
            variant="secondary"
            onPress={() => {
              void actions.refresh();
            }}
          />
        </View>
      ) : pins.status !== "ready" ? (
        <ActivityIndicator
          accessibilityLabel="Loading pinned messages"
          color={colors.secondary}
          style={{ marginVertical: spacing.xl }}
        />
      ) : pins.items.length === 0 ? (
        <View style={[styles.center, { gap: spacing.sm, paddingVertical: spacing.xl }]}>
          <Pin size={22} color={colors.secondary} strokeWidth={iconStroke.regular} />
          <AppText variant="headline" align="center">
            No pinned messages
          </AppText>
          <AppText color="secondary" align="center">
            Pin a message from its menu to keep it here for everyone.
          </AppText>
        </View>
      ) : (
        <View style={{ gap: spacing.md }}>
          {pins.problem === null ? null : (
            <Banner
              tone="offline"
              message={pins.problem}
              actionLabel="Try again"
              onAction={() => {
                void actions.refresh();
              }}
            />
          )}
          {pins.items.map((item) => (
            <PinnedCard
              key={item.id}
              item={item}
              now={now}
              nameOf={nameOf}
              busy={busy.includes(item.id)}
              canUnpin={canUnpin}
              onJump={() => onJump(item)}
              onToggleSaved={() => run(item.id, () => onToggleSaved(item))}
              onUnpin={() => unpin(item)}
            />
          ))}
          {pins.hasMore ? (
            <Button
              label="Show more"
              variant="secondary"
              busy={pins.loadingMore}
              onPress={() => {
                void actions.loadMore();
              }}
            />
          ) : null}
        </View>
      )}
    </CompactSheet>
  );
}

function PinnedCard({
  item,
  now,
  nameOf,
  busy,
  canUnpin,
  onJump,
  onToggleSaved,
  onUnpin,
}: {
  readonly item: PinnedMessageItem;
  readonly now: number;
  readonly nameOf: (userId: string) => string | undefined;
  readonly busy: boolean;
  readonly canUnpin: boolean;
  readonly onJump: () => void;
  readonly onToggleSaved: () => void;
  readonly onUnpin: () => void;
}) {
  const { colors, spacing } = useTheme();
  const author = item.author?.name ?? item.slackAuthor?.name ?? "Unknown person";
  const excerpt = pinnedExcerpt(item, nameOf);
  const eyebrow = pinnedLine(item, now);
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: colors.threadTint,
          borderColor: colors.border,
          padding: spacing.md,
          gap: spacing.sm,
        },
      ]}
    >
      <View
        accessible
        accessibilityLabel={`${eyebrow}. ${pinnedAuthorLine(item, now)}: ${excerpt}`}
        style={{ gap: spacing.sm }}
      >
        <View style={[styles.row, { gap: spacing.xs }]}>
          <Pin size={12} color={colors.secondary} strokeWidth={iconStroke.regular} />
          <AppText variant="caption" color="secondary" numberOfLines={1} style={styles.shrink}>
            {eyebrow}
          </AppText>
        </View>
        <View style={[styles.row, { gap: spacing.sm }]}>
          <Avatar name={author} tintKey={authorTintKeyOf(item)} size={24} shape="circle" />
          <AppText variant="footnote" numberOfLines={1} style={[styles.bold, styles.shrink]}>
            {pinnedAuthorLine(item, now)}
          </AppText>
        </View>
        {excerpt === "" ? null : (
          <AppText variant="callout" numberOfLines={4}>
            {excerpt}
          </AppText>
        )}
      </View>
      <View style={[styles.actions, { gap: spacing.sm, paddingTop: spacing.xs }]}>
        <CardAction label="Jump to message" trailing={ArrowRight} onPress={onJump} />
        <View style={styles.fill} />
        <CardAction
          label={item.isSaved ? "Saved" : "Save"}
          leading={item.isSaved ? BookmarkCheck : Bookmark}
          accessibilityLabel={item.isSaved ? "Remove from Later" : "Save for later"}
          selected={item.isSaved}
          disabled={busy}
          onPress={onToggleSaved}
        />
        {canUnpin ? (
          <CardAction label="Unpin" leading={PinOff} disabled={busy} onPress={onUnpin} />
        ) : null}
      </View>
    </View>
  );
}

function CardAction({
  label,
  leading: Leading,
  trailing: Trailing,
  accessibilityLabel,
  selected = false,
  disabled = false,
  onPress,
}: {
  readonly label: string;
  readonly leading?: typeof Pin;
  readonly trailing?: typeof Pin;
  readonly accessibilityLabel?: string;
  readonly selected?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const { colors, spacing } = useTheme();
  const ink = selected ? colors.tertiaryInk : colors.onSurface;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => [
        styles.pill,
        {
          gap: spacing.xs,
          borderColor: colors.border,
          backgroundColor: pressed ? colors.hover : colors.surface,
          opacity: disabled ? 0.45 : 1,
        },
      ]}
    >
      {Leading === undefined ? null : (
        <Leading size={14} color={ink} strokeWidth={iconStroke.regular} />
      )}
      <AppText variant="footnote" style={{ color: ink }}>
        {label}
      </AppText>
      {Trailing === undefined ? null : (
        <Trailing size={14} color={ink} strokeWidth={iconStroke.regular} />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: "center" },
  card: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth },
  row: { flexDirection: "row", alignItems: "center" },
  actions: { flexDirection: "row", alignItems: "center", flexWrap: "wrap" },
  shrink: { flexShrink: 1 },
  fill: { flex: 1 },
  bold: { fontWeight: "600" },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 30,
    paddingHorizontal: 10,
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
});

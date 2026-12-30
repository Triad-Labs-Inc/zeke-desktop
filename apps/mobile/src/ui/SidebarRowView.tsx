import { unreadCountWords } from "@zeke/shared/unreadCounts";
import { memo, type NamedExoticComponent, useRef } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import { rowAccessibilityLabel, rowNameOf, type SidebarRow } from "../lib/sidebarModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { showActionMenu } from "./actionMenu.ts";
import { AppText } from "./AppText.tsx";
import { OnlineDot, QuietLabel, UnreadMarks } from "./Marks.tsx";
import { RowAvatar } from "./RowAvatar.tsx";

/**
 * How a row is drawn:
 * - `compact`: Home's Favorites, Channels and Direct messages, one line;
 *   a read row is quiet, an unread one (under Unreads only) is bold.
 * - `unread`: Home's Unread, a larger picture, the time in ink and a line
 *   of what is new.
 * - `dm`: the DMs tab, the largest picture and two lines of the last entry.
 */
export type SidebarRowVariant = "compact" | "unread" | "dm";

const avatarSizes: Readonly<Record<SidebarRowVariant, number>> = {
  compact: 26,
  unread: 38,
  dm: 44,
};

const paddingVertical: Readonly<Record<SidebarRowVariant, number>> = {
  compact: 11,
  unread: 10,
  dm: 12,
};

interface SidebarRowProps {
  readonly row: SidebarRow;
  readonly variant?: SidebarRowVariant;
  /** The time of the newest activity, for the `unread` and `dm` rows. */
  readonly timeLabel?: string | null;
  /** Whether the row can be hidden (a listed conversation that is not notes). */
  readonly canHide: boolean;
  /** Each action takes the row's id. */
  readonly onOpen: (id: string) => void;
  readonly onHide: (id: string) => void;
  readonly onToggleFavorite: (id: string) => void;
}

/**
 * One channel or conversation in Home or the DMs tab. A conversation
 * swipes left to Hide; a long press offers the same, and the star, for
 * anyone who does not swipe. That a row syncs with Slack, or that someone is
 * away or offline, is only spoken: the chat's header shows Slack.
 *
 * Memoized, as Home may hold a thousand: give it a kept row
 * (`createHomeSections`) and actions that stay the same (`useRowActions`),
 * never a function made while drawing. Its type makes taking `memo` away an error.
 */
export const SidebarRowView: NamedExoticComponent<SidebarRowProps> = memo(function SidebarRowView({
  row,
  variant = "compact",
  timeLabel,
  canHide,
  onOpen,
  onHide,
  onToggleFavorite,
}: SidebarRowProps) {
  const { colors, spacing } = useTheme();
  const swipeable = useRef<SwipeableMethods>(null);
  const emphasized = row.unread || row.mentionCount > 0;
  const size = avatarSizes[variant];
  const { name, isYou } = rowNameOf(row);

  const showActions = () => {
    showActionMenu(row.title, [
      {
        label: row.isFavorite ? "Remove from Favorites" : "Add to Favorites",
        onPress: () => onToggleFavorite(row.id),
      },
      ...(canHide
        ? [{ label: "Hide conversation", destructive: true, onPress: () => onHide(row.id) }]
        : []),
    ]);
  };

  const titleColor = row.muted
    ? colors.secondary
    : variant === "compact" && !emphasized
      ? colors.secondary
      : colors.onSurface;
  const titleWeight =
    variant === "unread" || (emphasized && !row.muted)
      ? styles.bold
      : variant === "dm"
        ? styles.medium
        : null;
  const time =
    variant === "compact" || timeLabel === undefined || timeLabel === null ? null : (
      <AppText
        variant="caption"
        maxFontSizeMultiplier={1.4}
        style={{ color: emphasized && !row.muted ? colors.onSurface : colors.secondary }}
      >
        {timeLabel}
      </AppText>
    );
  const badges = (
    <>
      {row.muted ? (
        <AppText variant="caption" color="secondary">
          Muted
        </AppText>
      ) : null}
      {row.external ? (
        <QuietLabel label="EXT" accessibilityLabel="Shared with another company" tone="external" />
      ) : null}
    </>
  );
  // A channel has no last entry on the phone: Unread says what waits there instead.
  const detail =
    variant === "compact"
      ? null
      : (row.preview ??
        (variant === "unread" && row.kind === "channel"
          ? row.mentionCount > 0
            ? unreadCountWords(row.mentionCount, "mention", "mentions")
            : "New messages"
          : null));

  const content = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={rowAccessibilityLabel(row)}
      accessibilityHint="Long press for more"
      onPress={() => onOpen(row.id)}
      onLongPress={showActions}
      style={({ pressed }) => [
        styles.row,
        {
          paddingHorizontal: spacing.gutter,
          paddingVertical: paddingVertical[variant],
          gap: 14,
          alignItems: variant === "compact" ? "center" : "flex-start",
          backgroundColor: pressed ? colors.hover : colors.surfacePaper,
        },
      ]}
    >
      <View style={{ width: size, height: size }}>
        <RowAvatar
          kind={row.kind}
          isPrivate={row.isPrivate}
          people={row.avatarPeople}
          totalOthers={row.groupMemberCount}
          size={size}
          tile={variant === "unread"}
          emphasized={emphasized && !row.muted}
        />
        {row.presence === "online" ? (
          <View style={styles.presence}>
            <OnlineDot />
          </View>
        ) : null}
      </View>
      <View style={[styles.text, variant === "compact" ? null : styles.textGap]}>
        <View style={[styles.titleLine, { gap: spacing.xs }]}>
          <AppText
            variant="body"
            numberOfLines={1}
            style={[styles.title, { color: titleColor }, titleWeight]}
          >
            {name}
          </AppText>
          {isYou ? (
            <AppText variant="footnote" color="secondary" numberOfLines={1} style={styles.you}>
              You
            </AppText>
          ) : null}
          {badges}
          {time === null ? null : <View style={styles.push}>{time}</View>}
        </View>
        {row.company === null ? null : (
          <AppText
            variant={variant === "compact" ? "caption" : "footnote"}
            color="secondary"
            numberOfLines={1}
          >
            {row.company}
          </AppText>
        )}
        {detail === null ? null : (
          <View style={[styles.detailLine, { gap: spacing.sm }]}>
            <AppText
              variant="footnote"
              numberOfLines={variant === "dm" ? 2 : 1}
              style={[
                styles.detail,
                {
                  color:
                    variant === "dm" && emphasized && !row.muted
                      ? colors.onSurface
                      : colors.secondary,
                },
              ]}
            >
              {detail}
            </AppText>
            <View style={styles.mark}>
              <UnreadMarks unread={row.unread} mentionCount={row.mentionCount} />
            </View>
          </View>
        )}
      </View>
      {detail === null ? (
        <View style={[styles.trailing, variant === "compact" ? null : styles.trailingTop]}>
          <UnreadMarks unread={row.unread} mentionCount={row.mentionCount} />
        </View>
      ) : null}
    </Pressable>
  );

  if (!canHide) {
    return content;
  }
  return (
    <ReanimatedSwipeable
      ref={swipeable}
      friction={2}
      rightThreshold={48}
      renderRightActions={() => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Hide ${row.title}`}
          onPress={() => {
            swipeable.current?.close();
            onHide(row.id);
          }}
          style={[
            styles.hide,
            { backgroundColor: colors.secondary, paddingHorizontal: spacing.xl },
          ]}
        >
          <AppText variant="callout" style={{ color: colors.onSwipe }}>
            Hide
          </AppText>
        </Pressable>
      )}
    >
      {content}
    </ReanimatedSwipeable>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", minHeight: 48 },
  text: { flex: 1, gap: 2 },
  textGap: { gap: 3 },
  titleLine: { flexDirection: "row", alignItems: "center" },
  title: { flexShrink: 1 },
  bold: { fontWeight: "600" },
  medium: { fontWeight: "500" },
  you: { marginLeft: 3 },
  push: { marginLeft: "auto", paddingLeft: 8 },
  detailLine: { flexDirection: "row", alignItems: "flex-start" },
  detail: { flex: 1 },
  mark: { minWidth: 20, alignItems: "flex-end", paddingTop: 1 },
  trailing: { alignItems: "flex-end", justifyContent: "center", minWidth: 24 },
  trailingTop: { paddingTop: 4 },
  presence: { position: "absolute", right: -2, bottom: -2 },
  hide: { justifyContent: "center", alignItems: "center" },
});

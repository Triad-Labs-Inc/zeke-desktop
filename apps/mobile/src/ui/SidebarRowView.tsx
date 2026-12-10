import { useRef } from "react";
import { ActionSheetIOS, Pressable, StyleSheet, View } from "react-native";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import { rowAccessibilityLabel, type SidebarRow } from "../lib/sidebarModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";
import { PresenceDot, QuietLabel, UnreadMarks } from "./Marks.tsx";
import { RowAvatar } from "./RowAvatar.tsx";

/**
 * One channel or conversation in Home or the DMs tab. A conversation
 * swipes left to Hide; a long press offers the same, and the star, for
 * anyone who does not swipe.
 */
export function SidebarRowView({
  row,
  timeLabel,
  onPress,
  onHide,
  onToggleFavorite,
}: {
  readonly row: SidebarRow;
  /** The DMs tab's time of the last entry. */
  readonly timeLabel?: string | null;
  readonly onPress: () => void;
  /** Present only where the row can be hidden (a conversation that is not notes). */
  readonly onHide?: () => void;
  readonly onToggleFavorite: () => void;
}) {
  const { colors, spacing } = useTheme();
  const swipeable = useRef<SwipeableMethods>(null);
  const emphasized = row.unread || row.mentionCount > 0;

  const showActions = () => {
    const actions = [
      row.isFavorite ? "Remove from Favorites" : "Add to Favorites",
      ...(onHide === undefined ? [] : ["Hide conversation"]),
      "Cancel",
    ];
    ActionSheetIOS.showActionSheetWithOptions(
      {
        options: actions,
        cancelButtonIndex: actions.length - 1,
        ...(onHide === undefined ? {} : { destructiveButtonIndex: 1 }),
        title: row.title,
      },
      (index) => {
        if (index === 0) {
          onToggleFavorite();
        } else if (index === 1 && onHide !== undefined) {
          onHide();
        }
      },
    );
  };

  const content = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={rowAccessibilityLabel(row)}
      accessibilityHint="Long press for more"
      onPress={onPress}
      onLongPress={showActions}
      style={({ pressed }) => [
        styles.row,
        {
          paddingHorizontal: spacing.lg,
          paddingVertical: row.preview === null ? spacing.sm : spacing.md,
          gap: spacing.md,
          backgroundColor: pressed ? colors.hover : colors.surfacePaper,
        },
      ]}
    >
      <View>
        <RowAvatar
          kind={row.kind}
          isPrivate={row.isPrivate}
          people={row.avatarPeople}
          emphasized={emphasized && !row.muted}
        />
        {row.presence === null ? null : (
          <View style={styles.presence}>
            <PresenceDot presence={row.presence} />
          </View>
        )}
      </View>
      <View style={styles.text}>
        <View style={[styles.titleLine, { gap: spacing.xs }]}>
          <AppText
            variant="body"
            numberOfLines={1}
            {...(row.muted ? { color: "secondary" as const } : {})}
            style={[styles.title, emphasized && styles.emphasized]}
          >
            {row.title}
          </AppText>
          {row.muted ? (
            <AppText variant="caption" color="secondary">
              Muted
            </AppText>
          ) : null}
          {row.slack ? <QuietLabel label="Slack" accessibilityLabel="Synced with Slack" /> : null}
          {row.external ? (
            <QuietLabel label="EXT" accessibilityLabel="Shared with another company" />
          ) : null}
        </View>
        {row.company === null ? null : (
          <AppText variant="footnote" color="secondary" numberOfLines={1}>
            {row.company}
          </AppText>
        )}
        {row.preview === null ? null : (
          <AppText variant="footnote" color="secondary" numberOfLines={1}>
            {row.preview}
          </AppText>
        )}
      </View>
      <View style={[styles.trailing, { gap: spacing.xs }]}>
        {timeLabel === undefined || timeLabel === null ? null : (
          <AppText variant="caption" color="secondary">
            {timeLabel}
          </AppText>
        )}
        <UnreadMarks unread={row.unread} mentionCount={row.mentionCount} />
      </View>
    </Pressable>
  );

  if (onHide === undefined) {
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
            onHide();
          }}
          style={[
            styles.hide,
            { backgroundColor: colors.secondary, paddingHorizontal: spacing.xl },
          ]}
        >
          <AppText variant="callout" style={{ color: colors.surface }}>
            Hide
          </AppText>
        </Pressable>
      )}
    >
      {content}
    </ReanimatedSwipeable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", minHeight: 48 },
  text: { flex: 1, gap: 2 },
  titleLine: { flexDirection: "row", alignItems: "center" },
  title: { flexShrink: 1 },
  emphasized: { fontWeight: "600" },
  trailing: { alignItems: "flex-end", minWidth: 24 },
  presence: { position: "absolute", right: -2, bottom: -2 },
  hide: { justifyContent: "center", alignItems: "center" },
});

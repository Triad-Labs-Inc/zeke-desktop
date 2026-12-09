import { unreadCountLabel, unreadCountWords } from "@zeke/shared/unreadCounts";
import { StyleSheet, View } from "react-native";
import type { LivePresence } from "../lib/liveNotices.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";

/**
 * The small marks of a row and a tab: the clay unread dot, the mention
 * count, a person's presence, and the quiet Slack and `EXT` labels.
 */

/** The clay dot: something unread, never how much. */
function UnreadDot({ size = 8 }: { readonly size?: number }) {
  const { colors } = useTheme();
  return (
    <View
      accessibilityLabel="Unread"
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: colors.tertiary,
      }}
    />
  );
}

/** The words a count badge is read with: "3 mentions", or "3 unread" on the Inbox. */
export type CountNoun = readonly [singular: string, plural: string];

const mentionNoun: CountNoun = ["mention", "mentions"];

function CountBadge({ count, noun }: { readonly count: number; readonly noun: CountNoun }) {
  const { colors } = useTheme();
  return (
    <View
      accessibilityLabel={unreadCountWords(count, noun[0], noun[1])}
      style={[styles.badge, { backgroundColor: colors.tertiary }]}
    >
      <AppText variant="caption" style={[styles.badgeText, { color: colors.surface }]}>
        {unreadCountLabel(count)}
      </AppText>
    </View>
  );
}

/** A mention count when there are mentions, else the dot when unread, else nothing. */
export function UnreadMarks({
  unread,
  mentionCount,
  countNoun = mentionNoun,
}: {
  readonly unread: boolean;
  readonly mentionCount: number;
  /** What the count counts, for VoiceOver; mentions unless said. */
  readonly countNoun?: CountNoun;
}) {
  if (mentionCount > 0) {
    return <CountBadge count={mentionCount} noun={countNoun} />;
  }
  return unread ? <UnreadDot /> : null;
}

export function PresenceDot({ presence }: { readonly presence: LivePresence }) {
  const { colors } = useTheme();
  const fill =
    presence === "online" ? colors.online : presence === "away" ? colors.toggleOff : "transparent";
  return (
    <View
      accessibilityLabel={
        presence === "online" ? "Online" : presence === "away" ? "Away" : "Offline"
      }
      style={[
        styles.presence,
        {
          backgroundColor: fill,
          borderColor: presence === "offline" ? colors.secondary : colors.surface,
        },
      ]}
    />
  );
}

/** A quiet word in a hairline box: `Slack` on a synced row, `EXT` on a shared one. */
export function QuietLabel({
  label,
  accessibilityLabel,
}: {
  readonly label: string;
  readonly accessibilityLabel: string;
}) {
  const { colors, radii } = useTheme();
  return (
    <View
      accessibilityLabel={accessibilityLabel}
      style={[styles.label, { borderColor: colors.border, borderRadius: radii.sm }]}
    >
      <AppText variant="caption" color="secondary" style={styles.labelText}>
        {label}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    minWidth: 20,
    height: 20,
    borderRadius: 10,
    paddingHorizontal: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: { fontWeight: "700", letterSpacing: 0 },
  presence: { width: 10, height: 10, borderRadius: 5, borderWidth: 2 },
  label: { borderWidth: StyleSheet.hairlineWidth * 2, paddingHorizontal: 4 },
  labelText: { fontSize: 10, lineHeight: 14, letterSpacing: 0.4 },
});

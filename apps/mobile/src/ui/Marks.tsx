import { unreadCountLabel, unreadCountWords } from "@zeke/shared/unreadCounts";
import { StyleSheet, View } from "react-native";
import type { LivePresence } from "../lib/liveNotices.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";

/**
 * The small marks of a row and a tab: the clay unread dot, the mention
 * count, a person's presence, and the quiet pill labels (`EXT`, `Archived`).
 */

/** A 2-point ring in the surface behind a mark, so a mark over an icon reads as cut out of it. */
const ringOf = (ringColor: string | undefined) =>
  ringColor === undefined ? null : { borderWidth: 2, borderColor: ringColor };

/** The clay dot: something unread, never how much. */
function UnreadDot({ ringColor }: { readonly ringColor: string | undefined }) {
  const { colors } = useTheme();
  const size = ringColor === undefined ? 8 : 12;
  return (
    <View
      accessibilityLabel="Unread"
      style={[
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: colors.tertiary,
        },
        ringOf(ringColor),
      ]}
    />
  );
}

/** The words a count badge is read with: "3 mentions", or "3 unread" on the Inbox. */
export type CountNoun = readonly [singular: string, plural: string];

const mentionNoun: CountNoun = ["mention", "mentions"];

function CountBadge({
  count,
  noun,
  ringColor,
}: {
  readonly count: number;
  readonly noun: CountNoun;
  readonly ringColor: string | undefined;
}) {
  const { colors } = useTheme();
  return (
    <View
      accessibilityLabel={unreadCountWords(count, noun[0], noun[1])}
      style={[
        styles.badge,
        { backgroundColor: colors.tertiary },
        ringColor === undefined ? null : styles.ringedBadge,
        ringOf(ringColor),
      ]}
    >
      <AppText variant="caption" style={[styles.badgeText, { color: colors.primaryForeground }]}>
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
  ringColor,
}: {
  readonly unread: boolean;
  readonly mentionCount: number;
  /** What the count counts, for VoiceOver; mentions unless said. */
  readonly countNoun?: CountNoun;
  /** The surface behind a mark drawn over an icon, such as a tab's. */
  readonly ringColor?: string;
}) {
  if (mentionCount > 0) {
    return <CountBadge count={mentionCount} noun={countNoun} ringColor={ringColor} />;
  }
  return unread ? <UnreadDot ringColor={ringColor} /> : null;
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
          borderColor: presence === "offline" ? colors.secondary : colors.surfacePaper,
        },
      ]}
    />
  );
}

/**
 * A quiet word in a soft pill: `Archived` on a channel, and `EXT`, in slate
 * (`tone="external"`), on one shared with another company.
 */
export function QuietLabel({
  label,
  accessibilityLabel,
  tone = "default",
}: {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly tone?: "default" | "external";
}) {
  const { colors } = useTheme();
  const external = tone === "external";
  return (
    <View
      accessibilityLabel={accessibilityLabel}
      style={[
        styles.label,
        external ? styles.externalLabel : null,
        { backgroundColor: external ? colors.externalSurface : colors.surfaceMuted },
      ]}
    >
      <AppText
        variant="caption"
        color={external ? "externalInk" : "secondary"}
        style={[styles.labelText, external ? styles.externalText : null]}
      >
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
  ringedBadge: { minWidth: 24, height: 24, borderRadius: 12 },
  badgeText: { fontWeight: "700", letterSpacing: 0 },
  presence: { width: 10, height: 10, borderRadius: 5, borderWidth: 2 },
  label: { borderRadius: 4, paddingHorizontal: 5, paddingVertical: 1 },
  externalLabel: { paddingHorizontal: 6 },
  labelText: { fontSize: 10, lineHeight: 14, letterSpacing: 0.4 },
  externalText: { fontWeight: "600" },
});

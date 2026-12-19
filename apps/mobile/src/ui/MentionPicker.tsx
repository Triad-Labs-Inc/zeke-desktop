import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import type { MentionOption } from "../lib/mentionPicker.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";
import { Avatar } from "./Avatar.tsx";
import { QuietLabel } from "./Marks.tsx";

/**
 * The `@` picker above the message box: `@channel` and `@here` in a
 * channel (with a calm warning when the channel is large), then people,
 * the channel's first; someone only in Slack has the Slack mark and their
 * company.
 */
export function MentionPicker({
  options,
  channelName,
  peopleInChannel,
  onPick,
}: {
  readonly options: ReadonlyArray<MentionOption>;
  readonly channelName: string;
  readonly peopleInChannel: number;
  readonly onPick: (option: MentionOption) => void;
}) {
  const { colors, radii, spacing } = useTheme();
  if (options.length === 0) {
    return null;
  }
  return (
    <View
      accessibilityRole="menu"
      style={[
        styles.box,
        {
          backgroundColor: colors.surface,
          borderColor: colors.border,
          borderRadius: radii.lg,
          marginHorizontal: spacing.gutter,
        },
      ]}
    >
      <ScrollView keyboardShouldPersistTaps="always" style={styles.list}>
        {options.map((option) => {
          const key =
            option.kind === "broadcast" ? option.broadcast : `person:${option.candidate.userId}`;
          const title =
            option.kind === "broadcast" ? `@${option.broadcast}` : option.candidate.name;
          const subtitle =
            option.kind === "broadcast"
              ? option.broadcast === "channel"
                ? `Notify everyone in #${channelName}`
                : "Notify everyone online now"
              : option.candidate.slack
                ? option.candidate.company
                : option.candidate.inChannel
                  ? null
                  : "Not in this channel";
          const labelParts = [
            title,
            ...(option.kind === "person" && option.candidate.slack ? ["Only in Slack"] : []),
            ...(subtitle === null ? [] : [subtitle]),
          ];
          return (
            <Pressable
              key={key}
              accessibilityRole="menuitem"
              accessibilityLabel={labelParts.join(", ")}
              onPress={() => onPick(option)}
              style={({ pressed }) => [
                styles.row,
                {
                  paddingHorizontal: spacing.md,
                  paddingVertical: spacing.sm,
                  gap: spacing.md,
                  backgroundColor: pressed ? colors.hover : "transparent",
                },
              ]}
            >
              {option.kind === "broadcast" ? (
                <View style={[styles.symbol, { backgroundColor: colors.surfaceMuted }]}>
                  <AppText variant="callout" color="secondary">
                    @
                  </AppText>
                </View>
              ) : (
                <Avatar
                  name={option.candidate.name}
                  tintKey={option.candidate.userId}
                  size={28}
                  shape="circle"
                />
              )}
              <View style={styles.text}>
                <View style={[styles.title, { gap: spacing.xs }]}>
                  <AppText variant="callout" numberOfLines={1} style={styles.shrink}>
                    {title}
                  </AppText>
                  {option.kind === "person" && option.candidate.slack ? (
                    <QuietLabel label="Slack" accessibilityLabel="Only in Slack" />
                  ) : null}
                </View>
                {subtitle === null ? null : (
                  <AppText variant="caption" color="secondary" numberOfLines={1}>
                    {subtitle}
                  </AppText>
                )}
                {option.kind === "broadcast" && option.warn ? (
                  <AppText variant="caption" color="tertiaryInk" numberOfLines={2}>
                    {option.broadcast === "channel"
                      ? `This notifies all ${peopleInChannel} people here.`
                      : "This notifies everyone here who is online."}
                  </AppText>
                ) : null}
              </View>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  list: { maxHeight: 240 },
  row: { flexDirection: "row", alignItems: "center" },
  symbol: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  text: { flex: 1, minWidth: 0 },
  title: { flexDirection: "row", alignItems: "center" },
  shrink: { flexShrink: 1 },
});

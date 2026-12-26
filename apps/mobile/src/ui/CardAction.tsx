import { Pressable, StyleSheet } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";
import type { Icon } from "./icons.ts";

/** A small pill under a card or a row, with an icon and a word: "Snooze 1h", "Jump →". */
export function CardAction({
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
  pill: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 30,
    paddingHorizontal: 10,
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
});

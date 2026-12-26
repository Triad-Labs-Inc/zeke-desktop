import { Pressable, StyleSheet, useWindowDimensions } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";
import type { Icon } from "./icons.ts";

/** The least width a name and its number take at the default text size. */
const leastWidth = 132;

/**
 * A place one tap from Home, with its number (none at 0). Buttons beside
 * each other in a wrapping row share it equally; with large text, where
 * they no longer fit, each takes a line of its own.
 */
export function ShortcutButton({
  Glyph,
  label,
  count,
  accessibilityLabel,
  accessibilityHint,
  onPress,
}: {
  readonly Glyph: Icon;
  readonly label: string;
  readonly count: number;
  /** The name and the number, as a screen reader says them. */
  readonly accessibilityLabel: string;
  readonly accessibilityHint: string;
  readonly onPress: () => void;
}) {
  const { colors, spacing } = useTheme();
  const { fontScale, width } = useWindowDimensions();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        {
          // Never past the screen, at the largest text sizes.
          minWidth: Math.min(leastWidth * fontScale, width - 2 * spacing.gutter),
          borderColor: colors.border,
          backgroundColor: pressed ? colors.hover : colors.surface,
        },
      ]}
    >
      <Glyph size={17} color={colors.secondary} strokeWidth={iconStroke.strong} />
      <AppText variant="callout" style={styles.label}>
        {label}
      </AppText>
      {count > 0 ? (
        <AppText variant="footnote" color="secondary">
          {String(count)}
        </AppText>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    flexGrow: 1,
    flexBasis: 0,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  label: { flex: 1 },
});

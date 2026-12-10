import { Pressable, StyleSheet } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";
import { X } from "./icons.ts";

/**
 * A small rounded pill: a filter that is on (`selected`, with an ✕ when
 * tapping takes it off), or one to turn on.
 */
export function Chip({
  label,
  onPress,
  selected = false,
  removable = false,
  disabled = false,
  accessibilityLabel,
}: {
  readonly label: string;
  readonly onPress: () => void;
  readonly selected?: boolean;
  readonly removable?: boolean;
  /** Shown dimmed and ignoring taps, as while a change is saved. */
  readonly disabled?: boolean;
  readonly accessibilityLabel?: string;
}) {
  const { colors, spacing } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected, disabled }}
      onPress={onPress}
      disabled={disabled}
      hitSlop={4}
      style={({ pressed }) => [
        styles.chip,
        {
          paddingHorizontal: spacing.md,
          gap: spacing.xs,
          borderColor: selected ? colors.secondary : colors.border,
          backgroundColor: pressed ? colors.hover : selected ? colors.selected : colors.surface,
          opacity: disabled ? 0.45 : 1,
        },
      ]}
    >
      <AppText variant="footnote" numberOfLines={1}>
        {label}
      </AppText>
      {removable ? <X size={14} color={colors.secondary} strokeWidth={iconStroke.regular} /> : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  chip: {
    minHeight: 32,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth * 2,
    flexDirection: "row",
    alignItems: "center",
  },
});

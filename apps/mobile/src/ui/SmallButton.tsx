import { ActivityIndicator, Pressable, StyleSheet } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";

/**
 * A compact outlined button for the end of a row (Join, Remove, Copy):
 * a sibling of the row's own button, never inside it, so VoiceOver reaches
 * both.
 */
export function SmallButton({
  label,
  onPress,
  accessibilityLabel,
  tone = "neutral",
  disabled = false,
  busy = false,
}: {
  readonly label: string;
  readonly onPress: () => void;
  /** What VoiceOver reads when the label alone does not say what it acts on. */
  readonly accessibilityLabel?: string;
  readonly tone?: "neutral" | "problem";
  readonly disabled?: boolean;
  readonly busy?: boolean;
}) {
  const { colors, radii, spacing } = useTheme();
  const inactive = disabled || busy;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: inactive, busy }}
      disabled={inactive}
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => [
        styles.base,
        {
          borderRadius: radii.md,
          paddingHorizontal: spacing.md,
          borderColor: colors.borderStrong,
          backgroundColor: pressed ? colors.hover : colors.surface,
        },
        inactive && !busy && styles.disabled,
      ]}
    >
      {busy ? (
        <ActivityIndicator color={colors.secondary} />
      ) : (
        <AppText variant="footnote" color={tone === "problem" ? "problem" : "onSurface"}>
          {label}
        </AppText>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    minHeight: 34,
    minWidth: 64,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  disabled: { opacity: 0.45 },
});

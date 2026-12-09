import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";

export type ButtonVariant = "primary" | "secondary" | "plain";

/** A calm, full-width button: filled ink, an outlined paper one, or plain text. */
export function Button({
  label,
  onPress,
  variant = "primary",
  disabled = false,
  busy = false,
  accessibilityHint,
}: {
  readonly label: string;
  readonly onPress: () => void;
  readonly variant?: ButtonVariant;
  readonly disabled?: boolean;
  /** Shows a spinner in place of the label and ignores presses. */
  readonly busy?: boolean;
  readonly accessibilityHint?: string;
}) {
  const { colors, radii, spacing } = useTheme();
  const inactive = disabled || busy;
  const foreground =
    variant === "primary"
      ? colors.primaryForeground
      : variant === "plain"
        ? colors.secondary
        : colors.onSurface;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: inactive, busy }}
      {...(accessibilityHint === undefined ? {} : { accessibilityHint })}
      disabled={inactive}
      onPress={onPress}
      style={({ pressed }) => [
        styles.base,
        { borderRadius: radii.md, paddingHorizontal: spacing.lg },
        variant === "primary" && { backgroundColor: colors.primary },
        variant === "secondary" && {
          backgroundColor: pressed ? colors.hover : colors.surface,
          borderColor: colors.border,
          borderWidth: StyleSheet.hairlineWidth * 2,
        },
        variant === "plain" && pressed && { backgroundColor: colors.hover },
        variant === "primary" && pressed && styles.pressed,
        inactive && !busy && styles.disabled,
      ]}
    >
      <View style={styles.content}>
        {busy ? (
          <ActivityIndicator color={foreground} />
        ) : (
          <AppText variant="callout" style={{ color: foreground }}>
            {label}
          </AppText>
        )}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: { minHeight: 48, justifyContent: "center", alignSelf: "stretch" },
  content: { alignItems: "center", justifyContent: "center", flexDirection: "row" },
  pressed: { opacity: 0.85 },
  disabled: { opacity: 0.45 },
});

import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";

export type BannerTone = "problem" | "offline" | "info" | "success";

/** A quiet notice above a screen's content, with an optional action. */
export function Banner({
  tone,
  message,
  actionLabel,
  onAction,
}: {
  readonly tone: BannerTone;
  readonly message: string;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
}) {
  const { colors, radii, spacing } = useTheme();
  const palette = {
    problem: { background: colors.removedSurface, ink: colors.problem },
    offline: { background: colors.surfaceMuted, ink: colors.onSurface },
    info: { background: colors.threadTint, ink: colors.onSurface },
    success: { background: colors.addedSurface, ink: colors.added },
  }[tone];
  return (
    <View
      {...(tone === "problem" ? { accessibilityRole: "alert" as const } : {})}
      style={[
        styles.row,
        {
          backgroundColor: palette.background,
          borderRadius: radii.md,
          padding: spacing.md,
          gap: spacing.md,
        },
      ]}
    >
      <AppText variant="footnote" style={[styles.message, { color: palette.ink }]}>
        {message}
      </AppText>
      {actionLabel === undefined || onAction === undefined ? null : (
        <Pressable accessibilityRole="button" onPress={onAction} hitSlop={8}>
          <AppText variant="footnote" style={[styles.action, { color: palette.ink }]}>
            {actionLabel}
          </AppText>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  message: { flex: 1 },
  action: { fontWeight: "600", textDecorationLine: "underline" },
});

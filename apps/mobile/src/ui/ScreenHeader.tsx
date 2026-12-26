import type { Href } from "expo-router";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";
import { BackButton } from "./BackButton.tsx";

/**
 * A pushed screen's top bar: Back, the title, and an optional action at
 * the end. `bar` spans the top of a list screen with a hairline under it;
 * `inline` sits as the first item of a scrolling screen's padded content,
 * with a larger title and no rule; `shell` is a list one tap from Home, on
 * Home's own margins with its round button.
 */
export function ScreenHeader({
  title,
  trailing,
  variant = "bar",
  fallback,
}: {
  readonly title: string;
  readonly trailing?: ReactNode;
  readonly variant?: "bar" | "inline" | "shell";
  /** Where Back goes when a link opened the screen with nothing under it. */
  readonly fallback?: Href;
}) {
  const { colors, spacing } = useTheme();
  return (
    <View
      style={[
        styles.header,
        { gap: spacing.sm },
        variant === "bar" && [
          styles.bar,
          { paddingHorizontal: spacing.lg, borderBottomColor: colors.border },
        ],
        variant === "shell" && [styles.shell, { paddingHorizontal: spacing.gutter }],
      ]}
    >
      <BackButton round={variant === "shell"} {...(fallback === undefined ? {} : { fallback })} />
      <AppText
        variant={variant === "bar" ? "headline" : "title"}
        numberOfLines={1}
        accessibilityRole="header"
        style={[styles.title, variant === "shell" && styles.shellTitle]}
      >
        {title}
      </AppText>
      {trailing}
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center" },
  bar: { minHeight: 52, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { flex: 1 },
  shell: { minHeight: 60, gap: 12 },
  shellTitle: { fontWeight: "700", letterSpacing: -0.4 },
});

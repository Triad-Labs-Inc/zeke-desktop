import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";
import { BackButton } from "./BackButton.tsx";

/**
 * A pushed screen's top bar: Back, the title, and an optional action at
 * the end. `bar` spans the top of a list screen with a hairline under it;
 * `inline` sits as the first item of a scrolling screen's padded content,
 * with a larger title and no rule.
 */
export function ScreenHeader({
  title,
  trailing,
  variant = "bar",
}: {
  readonly title: string;
  readonly trailing?: ReactNode;
  readonly variant?: "bar" | "inline";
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
      ]}
    >
      <BackButton />
      <AppText
        variant={variant === "bar" ? "headline" : "title"}
        numberOfLines={1}
        accessibilityRole="header"
        style={styles.title}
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
});

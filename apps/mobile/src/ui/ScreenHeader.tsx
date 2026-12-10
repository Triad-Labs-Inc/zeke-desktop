import { useRouter } from "expo-router";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";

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
  const router = useRouter();
  const { colors, spacing } = useTheme();
  return (
    <View
      style={[
        styles.header,
        { gap: spacing.md },
        variant === "bar" && [
          styles.bar,
          { paddingHorizontal: spacing.lg, borderBottomColor: colors.border },
        ],
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Back"
        onPress={() => router.back()}
        hitSlop={12}
      >
        <AppText variant="title" color="secondary">
          ‹
        </AppText>
      </Pressable>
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

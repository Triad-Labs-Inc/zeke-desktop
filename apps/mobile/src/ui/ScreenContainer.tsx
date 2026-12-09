import type { ReactNode } from "react";
import { KeyboardAvoidingView, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useTheme } from "../theme/ThemeProvider.tsx";

/**
 * A screen on the paper surface, inside the safe area, that scrolls and
 * moves up with the keyboard. `footer` stays pinned below the content.
 */
export function ScreenContainer({
  children,
  footer,
  surface = "surfacePaper",
  centered = false,
  inTab = false,
}: {
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  readonly surface?: "surface" | "surfacePaper";
  /** Centers short content vertically, as on the sign-in screen. */
  readonly centered?: boolean;
  /** Inside a tab navigator, skip the bottom safe-area edge so padding does not double. */
  readonly inTab?: boolean;
}) {
  const { colors, spacing } = useTheme();
  return (
    <SafeAreaView
      {...(inTab ? { edges: ["top", "left", "right"] as const } : {})}
      style={[styles.fill, { backgroundColor: colors[surface] }]}
    >
      <KeyboardAvoidingView style={styles.fill} behavior="padding">
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[
            { padding: spacing.xl, gap: spacing.lg },
            centered && styles.centered,
          ]}
        >
          {children}
        </ScrollView>
        {footer === undefined ? null : (
          <View
            style={{ paddingHorizontal: spacing.xl, paddingBottom: spacing.lg, gap: spacing.sm }}
          >
            {footer}
          </View>
        )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  centered: { flexGrow: 1, justifyContent: "center" },
});

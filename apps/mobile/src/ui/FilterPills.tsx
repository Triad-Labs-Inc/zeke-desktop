import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";

export interface FilterPill {
  readonly key: string;
  readonly label: string;
  readonly selected: boolean;
  readonly onPress: () => void;
  readonly accessibilityLabel?: string;
  /** A quiet dot before the label in a kind's color: violet for Slides, green for Sheets. */
  readonly dotColor?: string;
}

/**
 * A row of airy pills that scrolls sideways: the one on is filled in ink,
 * the rest sit on the card surface. Each stays 44 points tall to tap.
 */
export function FilterPills({
  pills,
  accessibilityLabel,
  inset,
}: {
  readonly pills: ReadonlyArray<FilterPill>;
  readonly accessibilityLabel: string;
  /** The side margin of the strip; the shell's gutter unless said. */
  readonly inset?: number;
}) {
  const { colors, spacing } = useTheme();
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      accessibilityLabel={accessibilityLabel}
      style={styles.noGrow}
      contentContainerStyle={{ paddingHorizontal: inset ?? spacing.gutter, gap: spacing.sm }}
    >
      {pills.map((pill) => (
        <Pressable
          key={pill.key}
          accessibilityRole="button"
          accessibilityLabel={pill.accessibilityLabel ?? pill.label}
          accessibilityState={{ selected: pill.selected }}
          onPress={pill.onPress}
          style={styles.target}
        >
          {({ pressed }) => (
            <View
              style={[
                styles.pill,
                {
                  backgroundColor: pill.selected
                    ? colors.onSurface
                    : pressed
                      ? colors.hover
                      : colors.surface,
                  borderColor: pill.selected ? colors.onSurface : colors.border,
                },
              ]}
            >
              {pill.dotColor === undefined ? null : (
                <View
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  style={[
                    styles.dot,
                    { backgroundColor: pill.selected ? colors.onBadge : pill.dotColor },
                  ]}
                />
              )}
              <AppText
                variant="footnote"
                numberOfLines={1}
                maxFontSizeMultiplier={1.4}
                style={[styles.label, { color: pill.selected ? colors.onBadge : colors.onSurface }]}
              >
                {pill.label}
              </AppText>
            </View>
          )}
        </Pressable>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  noGrow: { flexGrow: 0 },
  target: { minHeight: 44, justifyContent: "center" },
  pill: {
    minHeight: 34,
    borderRadius: 11,
    borderWidth: 1,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  dot: { width: 6, height: 6, borderRadius: 3 },
  label: { fontWeight: "500" },
});

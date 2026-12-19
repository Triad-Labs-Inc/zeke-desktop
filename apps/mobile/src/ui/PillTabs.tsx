import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";

/**
 * Tabs as a row of pills that scrolls sideways (Paper M24): for more tabs
 * than fit side by side, so no label wraps or clips at a large text size.
 * Each tab is at least 44pt tall to tap.
 */
export function PillTabs<Value extends string>({
  options,
  value,
  onChange,
  accessibilityLabel,
  inset,
}: {
  readonly options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  readonly value: Value;
  readonly onChange: (value: Value) => void;
  readonly accessibilityLabel: string;
  /** The strip's side margin; 16 points unless said. */
  readonly inset?: number;
}) {
  const { colors, spacing } = useTheme();
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      accessibilityRole="tablist"
      accessibilityLabel={accessibilityLabel}
      style={styles.noGrow}
      contentContainerStyle={{ paddingHorizontal: inset ?? spacing.lg, gap: spacing.xs }}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            onPress={() => onChange(option.value)}
            style={styles.target}
          >
            {({ pressed }) => (
              <View
                style={[
                  styles.pill,
                  {
                    paddingHorizontal: spacing.md,
                    borderColor: selected ? colors.secondary : colors.border,
                    backgroundColor: selected
                      ? colors.selected
                      : pressed
                        ? colors.hover
                        : colors.surface,
                  },
                ]}
              >
                <AppText variant="footnote" color={selected ? "onSurface" : "secondary"}>
                  {option.label}
                </AppText>
              </View>
            )}
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  noGrow: { flexGrow: 0 },
  target: { minHeight: 44, justifyContent: "center" },
  pill: {
    minHeight: 32,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth * 2,
    alignItems: "center",
    justifyContent: "center",
  },
});

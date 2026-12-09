import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";

/** A calm iOS-style segmented control over a few labelled values. */
export function SegmentedControl<Value extends string>({
  options,
  value,
  onChange,
  accessibilityLabel,
}: {
  readonly options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  readonly value: Value;
  readonly onChange: (value: Value) => void;
  readonly accessibilityLabel: string;
}) {
  const { colors, radii } = useTheme();
  return (
    <View
      accessibilityRole="tablist"
      accessibilityLabel={accessibilityLabel}
      style={[styles.track, { backgroundColor: colors.surfaceMuted, borderRadius: radii.md }]}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            onPress={() => onChange(option.value)}
            style={[
              styles.segment,
              { borderRadius: radii.sm },
              selected && { backgroundColor: colors.surface, borderColor: colors.border },
              selected && styles.selected,
            ]}
          >
            <AppText variant="footnote" color={selected ? "onSurface" : "secondary"}>
              {option.label}
            </AppText>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  track: { flexDirection: "row", padding: 2 },
  segment: { flex: 1, alignItems: "center", paddingVertical: 6 },
  selected: { borderWidth: StyleSheet.hairlineWidth },
});

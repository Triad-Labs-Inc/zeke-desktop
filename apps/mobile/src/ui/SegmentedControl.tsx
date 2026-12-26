import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";

/** A calm iOS-style segmented control over a few labelled values. */
export function SegmentedControl<Value extends string>({
  options,
  value,
  onChange,
  accessibilityLabel,
  roomy = false,
}: {
  readonly options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  readonly value: Value;
  readonly onChange: (value: Value) => void;
  readonly accessibilityLabel: string;
  /** Taller, on a stronger track: a list screen's own tabs. */
  readonly roomy?: boolean;
}) {
  const { colors, radii } = useTheme();
  return (
    <View
      accessibilityRole="tablist"
      accessibilityLabel={accessibilityLabel}
      style={[
        styles.track,
        { backgroundColor: colors.surfaceMuted, borderRadius: radii.md },
        roomy && [styles.roomyTrack, { backgroundColor: colors.selected, borderRadius: radii.lg }],
      ]}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            onPress={() => onChange(option.value)}
            {...(roomy ? { hitSlop: { top: 6, bottom: 6 } } : {})}
            style={[
              styles.segment,
              { borderRadius: radii.sm },
              roomy && [styles.roomySegment, { borderRadius: radii.md }],
              selected && { backgroundColor: colors.surface, borderColor: colors.border },
              selected && styles.selected,
            ]}
          >
            <AppText
              variant="footnote"
              color={selected || roomy ? "onSurface" : "secondary"}
              {...(roomy
                ? {
                    align: "center" as const,
                    maxFontSizeMultiplier: 1.4,
                    style: selected ? styles.bold : styles.medium,
                  }
                : {})}
            >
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
  roomyTrack: { padding: 3 },
  roomySegment: { minHeight: 32, justifyContent: "center" },
  medium: { fontWeight: "500" },
  bold: { fontWeight: "600" },
});

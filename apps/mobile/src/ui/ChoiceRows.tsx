import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";
import { Card } from "./Card.tsx";
import { Check } from "./icons.ts";

/**
 * One choice among a few, as a card of rows with a check by the chosen
 * one. Each row is one VoiceOver radio button (its label, checked or not);
 * the check inside it is hidden, so nothing is read twice.
 */
export function ChoiceRows<Value>({
  options,
  value,
  disabled = false,
  groupLabel,
  onChoose,
}: {
  readonly options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  readonly value: Value;
  readonly disabled?: boolean;
  /** Said after each row's label, so VoiceOver tells which choice it belongs to. */
  readonly groupLabel: string;
  readonly onChoose: (value: Value) => void;
}) {
  const { colors, spacing } = useTheme();
  return (
    <Card inset={spacing.lg}>
      {options.map((option) => {
        const checked = option.value === value;
        return (
          <Pressable
            key={option.label}
            accessibilityRole="radio"
            accessibilityLabel={option.label}
            accessibilityHint={groupLabel}
            accessibilityState={{ checked, disabled }}
            disabled={disabled}
            onPress={() => onChoose(option.value)}
            style={({ pressed }) => [
              styles.row,
              { paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: spacing.md },
              pressed && { backgroundColor: colors.hover },
            ]}
          >
            <AppText style={styles.label} color={disabled ? "secondary" : "onSurface"}>
              {option.label}
            </AppText>
            <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              {checked ? (
                <Check size={18} color={colors.primary} strokeWidth={iconStroke.active} />
              ) : (
                <View style={styles.checkSlot} />
              )}
            </View>
          </Pressable>
        );
      })}
    </Card>
  );
}

const styles = StyleSheet.create({
  checkSlot: { width: 18, height: 18 },
  row: { flexDirection: "row", alignItems: "center", minHeight: 48 },
  label: { flex: 1 },
});

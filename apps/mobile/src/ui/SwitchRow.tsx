import { Pressable, StyleSheet, Switch, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";

/**
 * A setting that is on or off: one accessible switch for VoiceOver (the
 * whole row, with its label and hint), and the iOS switch drawn inside it,
 * hidden from VoiceOver so it is not read twice.
 */
export function SwitchRow({
  label,
  detail,
  value,
  disabled = false,
  onChange,
}: {
  readonly label: string;
  readonly detail?: string;
  readonly value: boolean;
  readonly disabled?: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  const { colors, spacing } = useTheme();
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      {...(detail === undefined ? {} : { accessibilityHint: detail })}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => onChange(!value)}
      style={({ pressed }) => [
        styles.row,
        { padding: spacing.lg, gap: spacing.md },
        pressed && { backgroundColor: colors.hover },
      ]}
    >
      <View style={styles.text}>
        <AppText>{label}</AppText>
        {detail === undefined ? null : (
          <AppText variant="footnote" color="secondary">
            {detail}
          </AppText>
        )}
      </View>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Switch
          value={value}
          disabled={disabled}
          onValueChange={onChange}
          trackColor={{ false: colors.controlBorder, true: colors.action }}
          ios_backgroundColor={colors.controlBorder}
          thumbColor={colors.onAction}
        />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", minHeight: 52 },
  text: { flex: 1, gap: 2 },
});

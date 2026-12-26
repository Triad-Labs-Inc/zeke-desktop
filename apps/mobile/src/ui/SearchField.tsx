import { StyleSheet, TextInput } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";

/** A one-line search box whose placeholder is its label, as Browse channels and a channel's people use. */
export function SearchField({
  label,
  value,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const { colors, radii, spacing, typography } = useTheme();
  return (
    <TextInput
      accessibilityLabel={label}
      value={value}
      onChangeText={onChange}
      placeholder={label}
      placeholderTextColor={colors.secondary}
      autoCapitalize="none"
      autoCorrect={false}
      clearButtonMode="while-editing"
      returnKeyType="search"
      style={[
        typography.body,
        styles.search,
        {
          color: colors.onSurface,
          backgroundColor: colors.surface,
          borderColor: colors.borderStrong,
          borderRadius: radii.md,
          paddingHorizontal: spacing.md,
        },
      ]}
    />
  );
}

const styles = StyleSheet.create({
  search: { minHeight: 44, borderWidth: 1, paddingVertical: 10 },
});

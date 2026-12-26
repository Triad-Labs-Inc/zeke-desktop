import { useState } from "react";
import { StyleSheet, TextInput, type TextInputProps, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { platformFontFamilies } from "../theme/fonts.ts";
import { AppText } from "./AppText.tsx";

/** A labelled text field with an optional hint or error below it. */
export function TextInputField({
  label,
  value,
  onChangeText,
  placeholder,
  hint,
  error,
  maxLength,
  autoFocus,
  multiline,
  monospace,
  returnKeyType,
  onSubmitEditing,
  autoCapitalize = "sentences",
}: {
  readonly label: string;
  readonly value: string;
  readonly onChangeText: (text: string) => void;
  readonly placeholder?: string;
  readonly hint?: string;
  /** Shown in place of the hint, in the problem color. */
  readonly error?: string | undefined;
  readonly maxLength?: number;
  readonly autoFocus?: boolean;
  readonly multiline?: boolean;
  readonly monospace?: boolean;
  readonly returnKeyType?: TextInputProps["returnKeyType"];
  readonly onSubmitEditing?: () => void;
  readonly autoCapitalize?: TextInputProps["autoCapitalize"];
}) {
  const { colors, radii, spacing, typography } = useTheme();
  const [focused, setFocused] = useState(false);
  const note = error ?? hint;
  return (
    <View style={{ gap: spacing.xs }}>
      <AppText variant="footnote" color="secondary">
        {label}
      </AppText>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={onChangeText}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        placeholderTextColor={colors.secondary}
        autoCapitalize={autoCapitalize}
        autoCorrect={false}
        {...(placeholder === undefined ? {} : { placeholder })}
        {...(maxLength === undefined ? {} : { maxLength })}
        {...(autoFocus === undefined ? {} : { autoFocus })}
        {...(multiline === undefined ? {} : { multiline })}
        {...(returnKeyType === undefined ? {} : { returnKeyType })}
        {...(onSubmitEditing === undefined ? {} : { onSubmitEditing })}
        style={[
          typography.body,
          styles.input,
          {
            color: colors.onSurface,
            backgroundColor: colors.surface,
            borderColor:
              error !== undefined ? colors.problem : focused ? colors.action : colors.borderStrong,
            borderRadius: radii.md,
            paddingHorizontal: spacing.md,
          },
          monospace === true && styles.monospace,
          multiline === true && styles.multiline,
        ]}
      />
      {note === undefined ? null : (
        <AppText variant="footnote" color={error !== undefined ? "problem" : "secondary"}>
          {note}
        </AppText>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  input: { minHeight: 48, borderWidth: 1, paddingVertical: 12 },
  monospace: { fontFamily: platformFontFamilies.mono, fontSize: 13 },
  multiline: { minHeight: 96, textAlignVertical: "top" },
});

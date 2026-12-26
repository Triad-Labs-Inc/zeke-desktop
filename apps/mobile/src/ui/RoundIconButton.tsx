import type { ReactNode } from "react";
import { Pressable, StyleSheet } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";

/**
 * A header's circular action in the calm shell: 38 points on the card
 * surface with a hairline, filled in the muted tone while it is on, or in
 * ink for a screen's main action (`filled`; its icon in `primaryForeground`).
 */
export function RoundIconButton({
  accessibilityLabel,
  accessibilityHint,
  selected,
  filled = false,
  disabled = false,
  onPress,
  children,
}: {
  readonly accessibilityLabel: string;
  readonly accessibilityHint?: string;
  /** For a toggle, such as Unread only. */
  readonly selected?: boolean;
  readonly filled?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
  /** The icon. */
  readonly children: ReactNode;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      {...(accessibilityHint === undefined ? {} : { accessibilityHint })}
      accessibilityState={{ disabled, ...(selected === undefined ? {} : { selected }) }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => [
        styles.box,
        {
          borderColor: filled ? colors.primary : colors.border,
          backgroundColor: filled
            ? colors.primary
            : pressed
              ? colors.hover
              : selected === true
                ? colors.surfaceMuted
                : colors.surface,
          opacity: disabled ? 0.45 : filled && pressed ? 0.85 : 1,
        },
      ]}
    >
      {children}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  box: {
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
});

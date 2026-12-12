import type { ReactNode } from "react";
import { Pressable, type StyleProp, StyleSheet, type ViewStyle } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";

/** A header's icon action: a 36-point square that fills while pressed. */
export function IconButton({
  accessibilityLabel,
  accessibilityHint,
  selected,
  disabled,
  onPress,
  style,
  children,
}: {
  readonly accessibilityLabel: string;
  readonly accessibilityHint?: string;
  /** For a toggle, such as a channel's star. */
  readonly selected?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
  readonly style?: StyleProp<ViewStyle>;
  /** The icon. */
  readonly children: ReactNode;
}) {
  const { colors, radii } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      {...(accessibilityHint === undefined ? {} : { accessibilityHint })}
      {...(selected === undefined && disabled === undefined
        ? {}
        : {
            accessibilityState: {
              ...(selected === undefined ? {} : { selected }),
              ...(disabled === undefined ? {} : { disabled }),
            },
          })}
      {...(disabled === undefined ? {} : { disabled })}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => [
        styles.box,
        { borderRadius: radii.lg, backgroundColor: pressed ? colors.hover : "transparent" },
        style,
      ]}
    >
      {children}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  box: { width: 36, height: 36, alignItems: "center", justifyContent: "center" },
});

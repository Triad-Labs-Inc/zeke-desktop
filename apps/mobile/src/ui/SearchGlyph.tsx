import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import type { ColorTokens } from "../theme/tokens.ts";

/** A magnifying glass drawn with two shapes, so it follows the theme like text does. */
export function SearchGlyph({
  size = 18,
  color = "secondary",
}: {
  readonly size?: number;
  readonly color?: keyof ColorTokens;
}) {
  const { colors } = useTheme();
  const ink = colors[color];
  const lens = Math.round(size * 0.68);
  const stroke = Math.max(1.5, Math.round(size / 9));
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ width: size, height: size }}
    >
      <View
        style={[
          styles.lens,
          {
            width: lens,
            height: lens,
            borderRadius: lens / 2,
            borderWidth: stroke,
            borderColor: ink,
          },
        ]}
      />
      <View
        style={[
          styles.handle,
          {
            width: Math.round(size * 0.4),
            height: stroke,
            borderRadius: stroke,
            backgroundColor: ink,
            right: 0,
            bottom: Math.round(size * 0.14),
          },
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  lens: { position: "absolute", left: 0, top: 0 },
  handle: { position: "absolute", transform: [{ rotate: "45deg" }] },
});

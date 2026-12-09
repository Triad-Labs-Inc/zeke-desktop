import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";

/** The Zeke mark: a "Z" on an ink tile with a terracotta corner. */
export function ZekeMark({ size = 56 }: { readonly size?: number }) {
  const { colors, radii } = useTheme();
  return (
    <View
      accessibilityRole="image"
      accessibilityLabel="Zeke"
      style={[
        styles.tile,
        {
          width: size,
          height: size,
          borderRadius: radii.lg + size / 8,
          backgroundColor: colors.primary,
        },
      ]}
    >
      <AppText
        variant="display"
        style={{ color: colors.primaryForeground, fontSize: size * 0.52, lineHeight: size * 0.62 }}
      >
        Z
      </AppText>
      <View
        style={[
          styles.corner,
          {
            width: size / 5,
            height: size / 5,
            borderRadius: size / 10,
            backgroundColor: colors.tertiary,
          },
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  tile: { alignItems: "center", justifyContent: "center" },
  corner: { position: "absolute", top: "14%", right: "14%" },
});

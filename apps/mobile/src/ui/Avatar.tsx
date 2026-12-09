import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";
import { initialOf } from "./initials.ts";

/** A rounded square with a workspace's or person's initial. */
export function Avatar({
  name,
  size = 40,
  shape = "rounded",
}: {
  readonly name: string;
  readonly size?: number;
  readonly shape?: "rounded" | "circle";
}) {
  const { colors, radii } = useTheme();
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.box,
        {
          width: size,
          height: size,
          borderRadius: shape === "circle" ? size / 2 : radii.lg,
          backgroundColor: colors.surfaceMuted,
          borderColor: colors.border,
        },
      ]}
    >
      <AppText variant={size >= 40 ? "headline" : "footnote"} color="onSurface">
        {initialOf(name)}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { alignItems: "center", justifyContent: "center", borderWidth: StyleSheet.hairlineWidth },
});

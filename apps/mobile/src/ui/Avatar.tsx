import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";
import { avatarTintOf } from "./avatarTint.ts";
import { initialOf } from "./initials.ts";

/**
 * A rounded square or a circle with a workspace's or person's initial. A
 * person sits on their tint (`avatarTint.ts`), from `tintKey`: their user id
 * or Slack person id. `null` draws the neutral fill, for a workspace tile, a
 * Slack app or an author whose account was deleted.
 */
export function Avatar({
  name,
  size = 40,
  shape = "rounded",
  tintKey,
}: {
  readonly name: string;
  readonly size?: number;
  readonly shape?: "rounded" | "circle";
  readonly tintKey: string | null;
}) {
  const { colors, avatarTints, radii } = useTheme();
  const tint = avatarTintOf(tintKey, avatarTints);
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
          backgroundColor: tint ?? colors.surfaceMuted,
          borderColor: tint ?? colors.border,
        },
      ]}
    >
      {/* Below 24 points the footnote initial would crowd the circle, so it scales with it. */}
      <AppText
        variant={size >= 40 ? "headline" : "footnote"}
        color="onSurface"
        style={size < 24 ? { fontSize: Math.round(size * 0.5), lineHeight: size } : undefined}
      >
        {initialOf(name)}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { alignItems: "center", justifyContent: "center", borderWidth: StyleSheet.hairlineWidth },
});

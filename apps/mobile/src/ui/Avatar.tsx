import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";
import { avatarTintOf } from "./avatarTint.ts";
import { initialOf } from "./initials.ts";

/**
 * A rounded square with a workspace's initial, or a circle with a person's.
 *
 * A person's circle sits on their tint (`avatarTint.ts`), the colour Zeke
 * Desktop gives them: from `tintKey` (their user id or Slack person id), or
 * from `name` when no key is passed. `tintKey={null}` draws the neutral
 * fill, for a workspace tile or an author whose account was deleted.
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
  readonly tintKey?: string | null;
}) {
  const { colors, avatarTints, radii } = useTheme();
  const key = tintKey === undefined ? (shape === "circle" ? name : null) : tintKey;
  const tint = avatarTintOf(key, avatarTints);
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

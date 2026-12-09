import { StyleSheet, View } from "react-native";
import type { RowKind } from "../lib/sidebarModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";
import { Avatar } from "./Avatar.tsx";

/**
 * A row's picture: `#` or a lock for a channel, a person's initial for a
 * one-to-one or notes, and two stacked initials for a group.
 */
export function RowAvatar({
  kind,
  isPrivate,
  names,
  size = 32,
}: {
  readonly kind: RowKind;
  readonly isPrivate: boolean;
  readonly names: ReadonlyArray<string>;
  readonly size?: number;
}) {
  const { colors, radii } = useTheme();
  if (kind === "channel") {
    return (
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[
          styles.center,
          {
            width: size,
            height: size,
            borderRadius: radii.md,
            backgroundColor: colors.surfaceMuted,
          },
        ]}
      >
        <AppText variant="callout" color="secondary">
          {isPrivate ? "⚿" : "#"}
        </AppText>
      </View>
    );
  }
  const [first = "?", second] = names;
  if (kind !== "group" || second === undefined) {
    return <Avatar name={first} size={size} shape="circle" />;
  }
  const small = Math.round(size * 0.72);
  return (
    <View style={{ width: size, height: size }}>
      <Avatar name={first} size={small} shape="circle" />
      <View style={[styles.back, { borderColor: colors.surface, borderRadius: small }]}>
        <Avatar name={second} size={small} shape="circle" />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: "center", justifyContent: "center" },
  back: { position: "absolute", right: -2, bottom: -2, borderWidth: 2 },
});

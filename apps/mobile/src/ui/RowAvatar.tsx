import { StyleSheet, View } from "react-native";
import type { AvatarPerson, RowKind } from "../lib/sidebarModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { Avatar } from "./Avatar.tsx";
import { Hash, Lock } from "./icons.ts";

/**
 * A row's picture: `#` or a lock for a channel, a person's tinted initial
 * for a one-to-one or notes, and two stacked initials for a group.
 */
export function RowAvatar({
  kind,
  isPrivate,
  people,
  size = 32,
  emphasized = false,
}: {
  readonly kind: RowKind;
  readonly isPrivate: boolean;
  readonly people: ReadonlyArray<AvatarPerson>;
  readonly size?: number;
  /** A channel with news draws its `#` in the text colour rather than the quiet one. */
  readonly emphasized?: boolean;
}) {
  const { colors } = useTheme();
  if (kind === "channel") {
    const Icon = isPrivate ? Lock : Hash;
    return (
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[styles.center, { width: size, height: size }]}
      >
        <Icon
          size={Math.round(size * (isPrivate ? 0.5 : 0.53))}
          color={emphasized ? colors.onSurface : colors.secondary}
          strokeWidth={iconStroke.regular}
        />
      </View>
    );
  }
  const [first, second] = people;
  if (kind !== "group" || second === undefined) {
    return (
      <Avatar name={first?.name ?? "?"} tintKey={first?.id ?? null} size={size} shape="circle" />
    );
  }
  // Two circles in the room of one: the first up and left, the second down
  // and right over it, cut out of the first by a ring of the row's paper.
  const mini = Math.round(size * 0.64);
  const ring = 2;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ width: size, height: size }}
    >
      <View style={styles.back}>
        <Avatar name={first?.name ?? "?"} tintKey={first?.id ?? null} size={mini} shape="circle" />
      </View>
      <View
        style={[
          styles.front,
          {
            padding: ring,
            borderRadius: (mini + ring * 2) / 2,
            backgroundColor: colors.surfacePaper,
          },
        ]}
      >
        <Avatar name={second.name} tintKey={second.id} size={mini} shape="circle" />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: "center", justifyContent: "center" },
  back: { position: "absolute", left: 0, top: 0 },
  front: { position: "absolute", right: 0, bottom: 0 },
});

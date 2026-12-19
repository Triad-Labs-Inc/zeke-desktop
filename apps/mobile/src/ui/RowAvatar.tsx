import { StyleSheet, View } from "react-native";
import type { AvatarPerson, RowKind } from "../lib/sidebarModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";
import { Avatar } from "./Avatar.tsx";
import { Hash, Lock } from "./icons.ts";

/**
 * A row's picture: `#` or a lock for a channel (bare, or on a bordered tile
 * in Home's Unread), a person's tinted initial for a one-to-one or notes,
 * two stacked initials for a group of two, and for three or more the first
 * person with the rest as a count.
 */
export function RowAvatar({
  kind,
  isPrivate,
  people,
  totalOthers,
  size = 32,
  emphasized = false,
  tile = false,
}: {
  readonly kind: RowKind;
  readonly isPrivate: boolean;
  readonly people: ReadonlyArray<AvatarPerson>;
  /** A group's other people, all of them (`SidebarRow.groupMemberCount`). */
  readonly totalOthers?: number | undefined;
  readonly size?: number;
  /** A channel with news draws its `#` in the text colour rather than the quiet one. */
  readonly emphasized?: boolean;
  /** A channel's `#` on a rounded, bordered tile the size of a person's circle. */
  readonly tile?: boolean;
}) {
  const { colors } = useTheme();
  if (kind === "channel") {
    const Icon = isPrivate ? Lock : Hash;
    const glyph = tile ? Math.round(size * 0.47) : Math.round(size * (isPrivate ? 0.5 : 0.53));
    return (
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[
          styles.center,
          { width: size, height: size },
          tile
            ? {
                borderRadius: Math.round(size * 0.32),
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface,
              }
            : null,
        ]}
      >
        <Icon
          size={isPrivate ? Math.round(glyph * 0.94) : glyph}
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
  // Past two people the second circle is a quiet count of the rest.
  const mini = Math.round(size * 0.64);
  const ring = 2;
  const rest = totalOthers !== undefined && totalOthers > 2 ? totalOthers - 1 : null;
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
        {rest === null ? (
          <Avatar name={second.name} tintKey={second.id} size={mini} shape="circle" />
        ) : (
          <View
            style={[
              styles.center,
              {
                width: mini,
                height: mini,
                borderRadius: mini / 2,
                backgroundColor: colors.surfaceMuted,
              },
            ]}
          >
            <AppText
              variant="caption"
              color="secondary"
              maxFontSizeMultiplier={1.2}
              style={[
                styles.count,
                { fontSize: Math.round(mini * 0.44), lineHeight: Math.round(mini * 0.6) },
              ]}
            >
              {String(rest)}
            </AppText>
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: "center", justifyContent: "center" },
  back: { position: "absolute", left: 0, top: 0 },
  front: { position: "absolute", right: 0, bottom: 0 },
  count: { fontWeight: "600", letterSpacing: 0 },
});

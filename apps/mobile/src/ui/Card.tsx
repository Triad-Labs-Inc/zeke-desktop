import { Children, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { Divider } from "./Divider.tsx";

/** A white card of rows on the paper surface, with hairlines between them. */
export function Card({
  children,
  inset = 0,
  radius,
}: {
  readonly children: ReactNode;
  /** How far the hairlines start from the left. */
  readonly inset?: number;
  /** Its corners; the theme's large radius unless said. */
  readonly radius?: number;
}) {
  const { colors, radii } = useTheme();
  const rows = Children.toArray(children);
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: colors.surface,
          borderRadius: radius ?? radii.lg,
          borderColor: colors.border,
        },
      ]}
    >
      {rows.map((row, index) => (
        <View key={index}>
          {index === 0 ? null : <Divider inset={inset} />}
          {row}
        </View>
      ))}
    </View>
  );
}

/**
 * One row of a card a `FlatList` draws item by item, for lists too long to
 * render at once: the first row rounds the top, the last the bottom.
 */
export function CardRow({
  index,
  count,
  inset = 0,
  children,
}: {
  readonly index: number;
  readonly count: number;
  /** How far the hairline above it starts from the left. */
  readonly inset?: number;
  readonly children: ReactNode;
}) {
  const { colors, radii } = useTheme();
  return (
    <View
      style={[
        styles.row,
        { backgroundColor: colors.surface, borderColor: colors.border },
        index === 0 && {
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopLeftRadius: radii.lg,
          borderTopRightRadius: radii.lg,
        },
        index === count - 1 && {
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomLeftRadius: radii.lg,
          borderBottomRightRadius: radii.lg,
        },
      ]}
    >
      {index === 0 ? null : <Divider inset={inset} />}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  row: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
});

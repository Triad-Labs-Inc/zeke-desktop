import { Children, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { Divider } from "./Divider.tsx";

/** A white card of rows on the paper surface, with hairlines between them. */
export function Card({
  children,
  inset = 0,
}: {
  readonly children: ReactNode;
  /** How far the hairlines start from the left. */
  readonly inset?: number;
}) {
  const { colors, radii } = useTheme();
  const rows = Children.toArray(children);
  return (
    <View
      style={[
        styles.card,
        { backgroundColor: colors.surface, borderRadius: radii.lg, borderColor: colors.border },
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

const styles = StyleSheet.create({
  card: { borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
});

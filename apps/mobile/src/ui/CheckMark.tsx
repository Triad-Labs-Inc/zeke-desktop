import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { Check } from "./icons.ts";

/** The tick at the end of the chosen row of a list of choices; an empty slot of its size otherwise. */
export function CheckMark({
  checked,
  color = "tertiaryInk",
}: {
  readonly checked: boolean;
  readonly color?: "tertiaryInk" | "primary";
}) {
  const { colors } = useTheme();
  return checked ? (
    <Check size={size} color={colors[color]} strokeWidth={iconStroke.strong} />
  ) : (
    <View style={styles.slot} />
  );
}

const size = 18;
const styles = StyleSheet.create({ slot: { width: size, height: size } });

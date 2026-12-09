import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";

/** A hairline in the border color. */
export function Divider({ inset = 0 }: { readonly inset?: number }) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        height: StyleSheet.hairlineWidth,
        backgroundColor: colors.border,
        marginLeft: inset,
      }}
    />
  );
}

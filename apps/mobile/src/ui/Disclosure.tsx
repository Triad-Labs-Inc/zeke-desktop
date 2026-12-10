import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";
import { ChevronRight } from "./icons.ts";

/** A row's trailing chevron, after an optional quiet detail such as a count. */
export function Disclosure({ detail }: { readonly detail?: string }) {
  const { colors, spacing } = useTheme();
  return (
    <View style={[styles.row, { gap: spacing.xs }]}>
      {detail === undefined ? null : <AppText color="secondary">{detail}</AppText>}
      <View style={styles.slot}>
        <ChevronRight size={14} color={colors.secondary} strokeWidth={iconStroke.chevron} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  slot: { width: 16, height: 16, alignItems: "center", justifyContent: "center" },
});

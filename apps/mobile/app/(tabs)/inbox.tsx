import { StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { AppText } from "../../src/ui/AppText.tsx";

/** Placeholder Inbox tab shell; the unified Inbox feed wires up in M6. */
export default function Inbox() {
  const { colors, spacing } = useTheme();
  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { paddingHorizontal: spacing.lg }]}>
        <AppText variant="title">Inbox</AppText>
      </View>
      <View style={[styles.empty, { padding: spacing.xl, gap: spacing.sm }]}>
        <AppText variant="headline">Inbox</AppText>
        <AppText color="secondary" align="center">
          Mentions, replies to your threads, and reactions are not yet connected on iOS.
        </AppText>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { minHeight: 52, justifyContent: "center" },
  empty: { flex: 1, alignItems: "center", justifyContent: "center" },
});

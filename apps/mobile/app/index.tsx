import { ActivityIndicator, StyleSheet, View } from "react-native";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { ZekeMark } from "../src/ui/ZekeMark.tsx";

/** The splash while the Keychain and the workspace list are read; the route guard moves on. */
export default function Splash() {
  const { colors, spacing } = useTheme();
  return (
    <View style={[styles.fill, { backgroundColor: colors.surfacePaper, gap: spacing.xl }]}>
      <ZekeMark size={64} />
      <ActivityIndicator accessibilityLabel="Loading Zeke" color={colors.secondary} />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, alignItems: "center", justifyContent: "center" },
});

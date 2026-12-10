import { ActivityIndicator, StyleSheet, View } from "react-native";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { splashMarkSize } from "../src/theme/tokens.ts";
import { ZekeMark } from "../src/ui/ZekeMark.tsx";

/**
 * The splash while the Keychain and the workspace list are read; the route
 * guard moves on. The mark is centred as on the native launch screen, and
 * the spinner hangs below it, so the hand-over shows no jump.
 */
export default function Splash() {
  const { colors, spacing } = useTheme();
  return (
    <View style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <ZekeMark size={splashMarkSize} />
      <View style={[styles.below, { marginTop: splashMarkSize / 2 + spacing.lg }]}>
        <ActivityIndicator accessibilityLabel="Loading Zeke" color={colors.secondary} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, alignItems: "center", justifyContent: "center" },
  below: { position: "absolute", top: "50%" },
});

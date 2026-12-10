import { ActivityIndicator, StyleSheet, View } from "react-native";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { ZekeMark } from "../src/ui/ZekeMark.tsx";

/**
 * The mark's size and place match the native launch screen's
 * (`splashScreen` in `app.config.ts`): centred, 68 points wide, so the
 * hand-over shows no jump. The spinner hangs below it.
 */
const markSize = 68;

/** The splash while the Keychain and the workspace list are read; the route guard moves on. */
export default function Splash() {
  const { colors, spacing } = useTheme();
  return (
    <View style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <ZekeMark size={markSize} />
      <View style={[styles.below, { marginTop: markSize / 2 + spacing.lg }]}>
        <ActivityIndicator accessibilityLabel="Loading Zeke" color={colors.secondary} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, alignItems: "center", justifyContent: "center" },
  below: { position: "absolute", top: "50%" },
});

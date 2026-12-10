import { useRouter } from "expo-router";
import { StyleSheet } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { IconButton } from "./IconButton.tsx";
import { ChevronLeft } from "./icons.ts";

/** A pushed screen's Back, its chevron flush with the screen's edge padding. */
export function BackButton() {
  const router = useRouter();
  const { colors } = useTheme();
  return (
    <IconButton accessibilityLabel="Back" onPress={() => router.back()} style={styles.edge}>
      <ChevronLeft size={22} color={colors.onSurface} strokeWidth={iconStroke.strong} />
    </IconButton>
  );
}

const styles = StyleSheet.create({ edge: { marginLeft: -8 } });

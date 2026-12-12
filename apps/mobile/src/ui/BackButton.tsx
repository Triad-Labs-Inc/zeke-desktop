import { type Href, useRouter } from "expo-router";
import { StyleSheet } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { IconButton } from "./IconButton.tsx";
import { ChevronLeft } from "./icons.ts";

/**
 * A pushed screen's Back, its chevron flush with the screen's edge padding.
 * A screen that can open with nothing under it (from a notification) names
 * where Back goes then (`fallback`).
 */
export function BackButton({ fallback }: { readonly fallback?: Href } = {}) {
  const router = useRouter();
  const { colors } = useTheme();
  const back = () => {
    if (fallback === undefined || router.canGoBack()) {
      router.back();
    } else {
      router.replace(fallback);
    }
  };
  return (
    <IconButton accessibilityLabel="Back" onPress={back} style={styles.edge}>
      <ChevronLeft size={22} color={colors.onSurface} strokeWidth={iconStroke.strong} />
    </IconButton>
  );
}

const styles = StyleSheet.create({ edge: { marginLeft: -8 } });

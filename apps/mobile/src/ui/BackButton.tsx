import { type Href, useRouter } from "expo-router";
import { StyleSheet } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { IconButton } from "./IconButton.tsx";
import { ChevronLeft } from "./icons.ts";
import { RoundIconButton } from "./RoundIconButton.tsx";

/**
 * A pushed screen's Back, its chevron flush with the screen's edge padding.
 * A screen that can open with nothing under it (from a notification) names
 * where Back goes then (`fallback`). `round` is the calm shell's: the
 * circle Home's header has.
 */
export function BackButton({
  fallback,
  round = false,
}: { readonly fallback?: Href; readonly round?: boolean } = {}) {
  const router = useRouter();
  const { colors } = useTheme();
  const back = () => {
    if (fallback === undefined || router.canGoBack()) {
      router.back();
    } else {
      router.replace(fallback);
    }
  };
  if (round) {
    return (
      <RoundIconButton accessibilityLabel="Back" onPress={back}>
        <ChevronLeft size={18} color={colors.onSurface} strokeWidth={iconStroke.chevron} />
      </RoundIconButton>
    );
  }
  return (
    <IconButton accessibilityLabel="Back" onPress={back} style={styles.edge}>
      <ChevronLeft size={22} color={colors.onSurface} strokeWidth={iconStroke.strong} />
    </IconButton>
  );
}

const styles = StyleSheet.create({ edge: { marginLeft: -8 } });

import { useRouter } from "expo-router";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { IconButton } from "./IconButton.tsx";
import { Search } from "./icons.ts";

/** The header's way into Search. */
export function SearchButton() {
  const router = useRouter();
  const { colors } = useTheme();
  return (
    <IconButton
      accessibilityLabel="Search"
      accessibilityHint="Searches messages, files, channels and people"
      onPress={() => router.push("/search")}
    >
      <Search size={20} color={colors.onSurface} strokeWidth={iconStroke.regular} />
    </IconButton>
  );
}

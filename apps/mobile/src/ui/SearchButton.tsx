import { useRouter } from "expo-router";
import { Pressable } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { SearchGlyph } from "./SearchGlyph.tsx";

/** The header's way into Search. */
export function SearchButton() {
  const router = useRouter();
  const { colors, radii } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Search"
      accessibilityHint="Searches messages, files, channels and people"
      onPress={() => router.push("/search")}
      hitSlop={8}
      style={({ pressed }) => ({
        width: 36,
        height: 36,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radii.md,
        backgroundColor: pressed ? colors.hover : "transparent",
      })}
    >
      <SearchGlyph size={18} />
    </Pressable>
  );
}

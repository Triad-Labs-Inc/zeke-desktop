import { useRouter } from "expo-router";
import { Pressable } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { Search } from "./icons.ts";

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
      hitSlop={4}
      style={({ pressed }) => ({
        width: 36,
        height: 36,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radii.lg,
        backgroundColor: pressed ? colors.hover : "transparent",
      })}
    >
      <Search size={20} color={colors.onSurface} strokeWidth={iconStroke.regular} />
    </Pressable>
  );
}

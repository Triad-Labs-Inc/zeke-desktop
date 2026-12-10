import { useRouter } from "expo-router";
import { Pressable } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { ChevronLeft } from "./icons.ts";

/** A pushed screen's Back: a chevron in a 36-point square, flush with the screen's edge padding. */
export function BackButton() {
  const router = useRouter();
  const { colors, radii } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Back"
      onPress={() => router.back()}
      hitSlop={8}
      style={({ pressed }) => ({
        width: 36,
        height: 36,
        marginLeft: -8,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radii.lg,
        backgroundColor: pressed ? colors.hover : "transparent",
      })}
    >
      <ChevronLeft size={22} color={colors.onSurface} strokeWidth={iconStroke.active} />
    </Pressable>
  );
}

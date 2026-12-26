import { spaceLetter } from "@zeke/shared/spaceLetter";
import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";
import { Shapes } from "./icons.ts";

/**
 * One Space: its letter in a quietly outlined square, where a person is a
 * filled circle; without a letter, the shapes that stand for Spaces in
 * general. The row it sits in says the name, so it is hidden from VoiceOver
 * and TalkBack.
 */
export function SpaceTile({ name, size }: { readonly name: string; readonly size: number }) {
  const { colors } = useTheme();
  const letter = spaceLetter(name);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.tile,
        {
          width: size,
          height: size,
          borderRadius: Math.round(size * 0.28),
          borderColor: colors.controlBorder,
        },
      ]}
    >
      {letter === null ? (
        <Shapes
          size={Math.round(size * 0.47)}
          color={colors.secondary}
          strokeWidth={iconStroke.regular}
        />
      ) : (
        // The square does not grow with the text size, so its letter barely does.
        <AppText variant="headline" color="secondary" maxFontSizeMultiplier={1.2}>
          {letter}
        </AppText>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  tile: {
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1.5,
    overflow: "hidden",
  },
});

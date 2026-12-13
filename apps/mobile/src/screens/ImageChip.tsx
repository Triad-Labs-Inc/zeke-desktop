import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { ImageIcon } from "../ui/icons.ts";

/**
 * The quiet chip a comment on a whole image carries in its quote box
 * (Paper I4), in the comment sheets: an image icon and "Image".
 */
export function ImageChip() {
  const { colors, radii } = useTheme();
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.chip, { backgroundColor: colors.surfaceMuted, borderRadius: radii.sm }]}
    >
      <ImageIcon size={13} color={colors.secondary} strokeWidth={iconStroke.strong} />
      <AppText variant="caption" color="secondary" numberOfLines={1} style={styles.label}>
        Image
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  chip: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  label: { fontWeight: "600" },
});

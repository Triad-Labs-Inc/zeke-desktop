import { Pressable, StyleSheet, View } from "react-native";
import type { DocNotice } from "../lib/docScreenModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { CircleAlert } from "../ui/icons.ts";

/**
 * The notice across the top of a doc, under its header (Paper M22): red
 * for a problem (the doc too large to edit), muted for what only needs
 * saying. It never covers the header, so Back always shows. A notice
 * that offers a rescue (the room refuses the edits made here) has
 * "Save as a copy".
 */
export function DocNoticeStrip({
  notice,
  saving,
  onSaveCopy,
}: {
  readonly notice: DocNotice;
  readonly saving: boolean;
  readonly onSaveCopy: () => void;
}) {
  const { colors } = useTheme();
  const problem = notice.tone === "problem";
  return (
    <View
      accessibilityRole={problem ? "alert" : "text"}
      style={[
        styles.strip,
        {
          backgroundColor: problem ? colors.removedSurface : colors.surfaceMuted,
          borderBottomColor: problem ? colors.removedBorder : colors.border,
        },
      ]}
    >
      <View style={styles.icon}>
        <CircleAlert
          size={18}
          color={problem ? colors.removed : colors.secondary}
          strokeWidth={iconStroke.strong}
        />
      </View>
      <AppText variant="callout" style={styles.text}>
        {notice.text}
      </AppText>
      {notice.rescue ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Save as a copy"
          accessibilityHint="Saves the edits that couldn't reach this doc as a new private doc."
          accessibilityState={{ disabled: saving, busy: saving }}
          disabled={saving}
          hitSlop={8}
          onPress={onSaveCopy}
          style={styles.actionButton}
        >
          <AppText
            variant="callout"
            color={saving ? "disabled" : "onSurface"}
            maxFontSizeMultiplier={1.4}
            style={styles.action}
          >
            Save as a copy
          </AppText>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  // Paper M22: 12 points tall padding, 16 in, a 20-point slot for the icon, 10 between.
  strip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
  },
  icon: { width: 20, flexShrink: 0 },
  text: { flex: 1 },
  actionButton: { minHeight: 44, justifyContent: "center", flexShrink: 0 },
  action: { fontWeight: "600", textDecorationLine: "underline" },
});

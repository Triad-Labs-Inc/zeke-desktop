import { useRouter } from "expo-router";
import { Pressable, StyleSheet, View } from "react-native";
import { docCardSubtitle, docPath, docTitleOf } from "../lib/docsListModel.ts";
import type { DocSharedCard } from "../lib/wire.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";
import { FileText } from "./icons.ts";

/**
 * The card of a doc shared in a channel or a DM (board M15): the doc's
 * icon, its title, "Doc · Can edit" with the role the share gave, and
 * Open. The card grants nothing: the doc screen checks access when it
 * opens, and says so when the person no longer has it.
 */
export function DocMessageCard({
  card,
  onMessageActions,
}: {
  readonly card: DocSharedCard;
  readonly onMessageActions?: () => void;
}) {
  const router = useRouter();
  const { colors, radii, spacing } = useTheme();
  const title = docTitleOf(card.title);
  const subtitle = docCardSubtitle(card.role);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${subtitle}`}
      accessibilityHint="Opens the doc"
      onPress={() => router.push(docPath(card.docId))}
      {...(onMessageActions === undefined
        ? {}
        : {
            onLongPress: onMessageActions,
            delayLongPress: 300,
            accessibilityActions: [{ name: "longpress", label: "Message actions" }],
            onAccessibilityAction: (event: {
              readonly nativeEvent: { readonly actionName: string };
            }) => {
              if (event.nativeEvent.actionName === "longpress") {
                onMessageActions();
              }
            },
          })}
      style={({ pressed }) => [
        styles.card,
        {
          borderColor: colors.border,
          borderRadius: radii.lg,
          backgroundColor: pressed ? colors.hover : colors.surface,
          paddingHorizontal: spacing.md,
          paddingVertical: spacing.md,
          gap: spacing.md,
        },
      ]}
    >
      <View style={[styles.tile, { borderRadius: radii.md, backgroundColor: colors.surfaceMuted }]}>
        <FileText size={18} color={colors.onSurface} strokeWidth={iconStroke.regular} />
      </View>
      <View style={styles.words}>
        <AppText variant="callout" numberOfLines={1} style={styles.title}>
          {title}
        </AppText>
        <AppText variant="caption" color="secondary" numberOfLines={1}>
          {subtitle}
        </AppText>
      </View>
      <View
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
        style={[
          styles.open,
          {
            borderColor: colors.border,
            backgroundColor: colors.surface,
            paddingHorizontal: spacing.md,
          },
        ]}
      >
        <AppText variant="footnote" style={styles.title}>
          Open
        </AppText>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "stretch",
    maxWidth: 440,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  tile: { width: 36, height: 36, alignItems: "center", justifyContent: "center" },
  words: { flex: 1, minWidth: 0, gap: 2 },
  title: { fontWeight: "600" },
  open: {
    height: 30,
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth * 2,
    alignItems: "center",
    justifyContent: "center",
  },
});

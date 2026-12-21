import { memo } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { authorTintKeyOf } from "../lib/messageModel.ts";
import { authorOf, fileBadgeOf, type SearchRowView } from "../lib/searchModel.ts";
import type { SearchHit } from "../lib/wire.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Avatar } from "../ui/Avatar.tsx";
import { HighlightedText } from "../ui/HighlightedText.tsx";
import { FileText, Pin } from "../ui/icons.ts";
import { RowAvatar } from "../ui/RowAvatar.tsx";

/** One hit of the Search screen: a message, a doc, a file, a channel or a person. */
export const SearchResultRow = memo(function SearchResultRow({
  hit,
  row,
  busy,
  onPress,
}: {
  readonly hit: SearchHit;
  readonly row: SearchRowView;
  /** A person's conversation is opening. */
  readonly busy: boolean;
  readonly onPress: (hit: SearchHit) => void;
}) {
  const { colors, spacing } = useTheme();
  const isMessage = hit["_tag"] === "SearchMessageHit";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={row.accessibilityLabel}
      accessibilityState={{ busy }}
      onPress={() => onPress(hit)}
      disabled={busy}
      style={({ pressed }) => [
        styles.row,
        {
          paddingHorizontal: spacing.gutter,
          paddingVertical: spacing.md,
          gap: 14,
          backgroundColor: pressed ? colors.hover : "transparent",
        },
      ]}
    >
      <Leading hit={hit} />
      <View style={[styles.body, { gap: spacing.xs }]}>
        {isMessage ? (
          <>
            <View style={[styles.line, { gap: spacing.sm }]}>
              <AppText variant="callout" numberOfLines={1} style={styles.shrink}>
                {row.title}
              </AppText>
              {row.pinned ? (
                <View
                  style={[
                    styles.badge,
                    { backgroundColor: colors.threadTint, borderColor: colors.border, gap: 3 },
                  ]}
                >
                  <Pin size={10} color={colors.tertiaryInk} strokeWidth={iconStroke.regular} />
                  <AppText variant="caption" color="tertiaryInk">
                    Pinned
                  </AppText>
                </View>
              ) : null}
              {row.timeLabel === null ? null : (
                <AppText variant="caption" color="secondary">
                  {row.timeLabel}
                </AppText>
              )}
            </View>
            <HighlightedText segments={row.segments} variant="footnote" numberOfLines={3} />
          </>
        ) : (
          <View style={[styles.line, { gap: spacing.sm }]}>
            <View style={styles.shrink}>
              <HighlightedText segments={row.segments} variant="callout" numberOfLines={1} />
            </View>
            {row.timeLabel === null ? null : (
              <AppText variant="caption" color="secondary">
                {row.timeLabel}
              </AppText>
            )}
          </View>
        )}
        {row.detail === "" ? null : (
          <AppText variant="caption" color="secondary" numberOfLines={1}>
            {row.detail}
          </AppText>
        )}
        {row.excerptSegments === null ? null : (
          <HighlightedText segments={row.excerptSegments} variant="footnote" numberOfLines={2} />
        )}
      </View>
      {busy ? (
        <ActivityIndicator color={colors.secondary} style={{ marginLeft: spacing.xs }} />
      ) : null}
    </Pressable>
  );
});

function Leading({ hit }: { readonly hit: SearchHit }) {
  const { colors, radii } = useTheme();
  switch (hit["_tag"]) {
    case "SearchMessageHit":
      return (
        <Avatar name={authorOf(hit)} tintKey={authorTintKeyOf(hit)} size={32} shape="circle" />
      );
    case "SearchFileHit":
      return (
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[
            styles.tile,
            {
              borderRadius: radii.md,
              backgroundColor: colors.surfaceMuted,
              borderColor: colors.border,
            },
          ]}
        >
          <AppText variant="caption" color="secondary" numberOfLines={1}>
            {fileBadgeOf(hit.name, hit.fileType)}
          </AppText>
        </View>
      );
    case "SearchChannelHit":
      return <RowAvatar kind="channel" isPrivate={hit.visibility === "private"} people={[]} />;
    case "SearchDocHit":
      return (
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={styles.docIcon}
        >
          <FileText size={20} color={colors.secondary} strokeWidth={iconStroke.regular} />
        </View>
      );
    default:
      return <Avatar name={hit.name} tintKey={hit.userId} size={32} shape="circle" />;
  }
}

const styles = StyleSheet.create({
  row: { minHeight: 44, flexDirection: "row", alignItems: "flex-start" },
  body: { flex: 1 },
  line: { flexDirection: "row", alignItems: "center" },
  shrink: { flex: 1 },
  docIcon: { width: 32, minHeight: 24, alignItems: "center", paddingTop: 2 },
  badge: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  tile: {
    width: 36,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth,
  },
});

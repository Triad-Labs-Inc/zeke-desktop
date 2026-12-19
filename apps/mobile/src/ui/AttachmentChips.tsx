import { Image, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { extensionBadge, fileSizeLabel, uploadProgressLabel } from "../lib/fileModel.ts";
import type { StagedUpload } from "../state/uploadController.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";
import { X } from "./icons.ts";

const chipWidth = 176;
const thumbSide = 40;

/** What a chip says under its name: its progress, Ready, or its problem. */
const statusOf = (upload: StagedUpload) => {
  if (upload.status === "ready") {
    return fileSizeLabel(upload.size);
  }
  if (upload.status === "uploading") {
    return uploadProgressLabel(upload.stored, upload.size);
  }
  return upload.problem ?? "Upload failed.";
};

/**
 * The files attached in a message box, above the text field: each with
 * its thumbnail or extension, its upload's progress, Remove, and Retry
 * when the upload failed and trying again may help.
 */
export function AttachmentChips({
  uploads,
  onRemove,
  onRetry,
}: {
  readonly uploads: ReadonlyArray<StagedUpload>;
  readonly onRemove: (id: string) => void;
  readonly onRetry: (id: string) => void;
}) {
  const { colors, radii, spacing } = useTheme();
  if (uploads.length === 0) {
    return null;
  }
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingHorizontal: spacing.gutter, gap: spacing.sm }}
    >
      {uploads.map((upload) => {
        const failed = upload.status === "failed" || upload.status === "blocked";
        const status = statusOf(upload);
        const fraction =
          upload.size <= 0 ? 0 : Math.min(1, Math.max(0, upload.stored / upload.size));
        return (
          // Not one accessible element: VoiceOver reaches the name and status, Retry and Remove each.
          <View
            key={upload.id}
            style={[
              styles.chip,
              {
                width: chipWidth,
                borderRadius: radii.md,
                borderColor: failed ? colors.problem : colors.border,
                backgroundColor: colors.surface,
                padding: spacing.xs,
                gap: spacing.sm,
              },
            ]}
          >
            {upload.isImage ? (
              <Image
                accessibilityIgnoresInvertColors
                source={{ uri: upload.uri }}
                resizeMode="cover"
                style={[styles.thumb, { borderRadius: radii.sm }]}
              />
            ) : (
              <View
                style={[
                  styles.thumb,
                  styles.badge,
                  { borderRadius: radii.sm, backgroundColor: colors.surfaceMuted },
                ]}
              >
                <AppText variant="caption" color="secondary" numberOfLines={1}>
                  {extensionBadge(upload.name)}
                </AppText>
              </View>
            )}
            <View style={styles.text}>
              <View
                accessible
                accessibilityLabel={`${upload.name}, ${status}`}
                style={styles.label}
              >
                <AppText variant="footnote" numberOfLines={1}>
                  {upload.name}
                </AppText>
                <AppText
                  variant="caption"
                  color={failed ? "problem" : "secondary"}
                  numberOfLines={2}
                >
                  {status}
                </AppText>
              </View>
              {upload.status === "uploading" ? (
                <View
                  style={[styles.track, { backgroundColor: colors.surfaceMuted }]}
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                >
                  <View
                    style={[
                      styles.fill,
                      {
                        width: `${String(Math.round(fraction * 100))}%`,
                        backgroundColor: colors.tertiary,
                      },
                    ]}
                  />
                </View>
              ) : null}
              {upload.status === "failed" && upload.canRetry ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Retry ${upload.name}`}
                  onPress={() => onRetry(upload.id)}
                  hitSlop={8}
                >
                  <AppText variant="caption" color="tertiaryInk" style={styles.action}>
                    Retry
                  </AppText>
                </Pressable>
              ) : null}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Remove ${upload.name}`}
              onPress={() => onRemove(upload.id)}
              hitSlop={10}
              style={styles.remove}
            >
              <X size={16} color={colors.secondary} strokeWidth={iconStroke.regular} />
            </Pressable>
          </View>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  thumb: { width: thumbSide, height: thumbSide },
  badge: { alignItems: "center", justifyContent: "center" },
  text: { flex: 1, minWidth: 0, gap: 2 },
  label: { gap: 2 },
  track: { height: 3, borderRadius: 2, overflow: "hidden" },
  fill: { height: 3 },
  action: { fontWeight: "600", textDecorationLine: "underline" },
  remove: { alignSelf: "flex-start", paddingHorizontal: 4 },
});

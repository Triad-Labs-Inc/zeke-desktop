import { type ReactNode, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { EditorMode, ImagePatch } from "../lib/docEditorBridge.ts";
import {
  type DocImageInfo,
  type DocImageTile,
  docImageAltOf,
  docImageAlignmentChoices,
  docImageAlignmentLabels,
  docImageCaptionOf,
  docImageSheetOf,
  docImageSizeLine,
  docImageWidthPresets,
} from "../lib/docMediaModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { askForText } from "../ui/actionMenu.ts";
import { AppText } from "../ui/AppText.tsx";
import { Card } from "../ui/Card.tsx";
import {
  ChevronRight,
  type Icon,
  Maximize2,
  MessageSquare,
  Replace,
  Share,
  Trash2,
} from "../ui/icons.ts";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { Sheet } from "../ui/Sheet.tsx";

const tileIcons: Readonly<Record<DocImageTile, Icon>> = {
  fullscreen: Maximize2,
  comment: MessageSquare,
  share: Share,
  replace: Replace,
};

const tileLabels: Readonly<Record<DocImageTile, string>> = {
  fullscreen: "Fullscreen",
  comment: "Comment",
  share: "Share",
  replace: "Replace",
};

const tileHints: Readonly<Record<DocImageTile, string>> = {
  fullscreen: "Opens the image large.",
  comment: "Writes a comment on this image.",
  share: "Saves or sends the image.",
  replace: "Picks another image to show in its place.",
};

/**
 * The sheet over a tapped image (Paper I4): its title (caption, else
 * "Image"), its size, and how many open comments it has for who may
 * comment; then Fullscreen, Comment (who may comment, never a viewer),
 * Share and Replace (an editor) as tiles; and for an editor, its caption,
 * width and alignment, and alternative text, then Delete image.
 */
export function DocImageSheet({
  image,
  mode,
  showComments,
  notice,
  onClose,
  onDismiss,
  onTile,
  onUpdate,
  onDelete,
  children,
}: {
  /** The tapped image, or `null` while the sheet is closed. */
  readonly image: DocImageInfo | null;
  readonly mode: EditorMode;
  readonly showComments: boolean;
  /** Why the last action did nothing (Share unavailable), or `null`. */
  readonly notice: string | null;
  readonly onClose: () => void;
  /** The sheet finished closing. */
  readonly onDismiss: () => void;
  readonly onTile: (tile: DocImageTile, image: DocImageInfo) => void;
  readonly onUpdate: (blockId: string, patch: ImagePatch) => void;
  readonly onDelete: (blockId: string) => void;
  /** Shown over the sheet: the large view. */
  readonly children?: ReactNode;
}) {
  // Kept while the sheet closes, so its words never change under the animation.
  const [shown, setShown] = useState(image);
  if (image !== null && image !== shown) setShown(image);
  const target = image ?? shown;
  const view = target === null ? null : docImageSheetOf(target, { mode, showComments });
  return (
    <Sheet
      visible={image !== null}
      title={view?.title ?? "Image"}
      onClose={onClose}
      onDismiss={onDismiss}
    >
      {target === null || view === null ? null : (
        <SheetBody
          // A new body for each image: a problem typed about one never shows on another.
          key={target.blockId}
          image={target}
          view={view}
          notice={notice}
          onTile={onTile}
          onUpdate={onUpdate}
          onDelete={onDelete}
        />
      )}
      {children}
    </Sheet>
  );
}

function SheetBody({
  image,
  view,
  notice,
  onTile,
  onUpdate,
  onDelete,
}: {
  readonly image: DocImageInfo;
  readonly view: ReturnType<typeof docImageSheetOf>;
  readonly notice: string | null;
  readonly onTile: (tile: DocImageTile, image: DocImageInfo) => void;
  readonly onUpdate: (blockId: string, patch: ImagePatch) => void;
  readonly onDelete: (blockId: string) => void;
}) {
  const { colors, radii, spacing } = useTheme();
  const [problem, setProblem] = useState<string | null>(null);
  const facts = [view.dimensions, view.commentsLine ?? ""].filter((part) => part !== "");

  const editText = (kind: "caption" | "alt") => {
    askForText({
      title: kind === "caption" ? "Caption" : "Alt text",
      message:
        kind === "caption"
          ? "Shown under the image."
          : "Describes the image for people who can't see it.",
      value: kind === "caption" ? image.caption : image.alt,
      submitLabel: "Save",
      onSubmit: (typed) => {
        const result = kind === "caption" ? docImageCaptionOf(typed) : docImageAltOf(typed);
        if (!result.ok) {
          setProblem(result.problem);
          return;
        }
        setProblem(null);
        onUpdate(
          image.blockId,
          kind === "caption" ? { caption: result.value } : { alt: result.value },
        );
      },
    });
  };

  return (
    <View style={{ gap: spacing.lg }}>
      {facts.length === 0 ? null : (
        <AppText variant="footnote" color="secondary" align="center">
          {facts.join(" · ")}
        </AppText>
      )}
      <View accessibilityRole="toolbar" accessibilityLabel="Image actions" style={styles.tiles}>
        {view.tiles.map((tile) => {
          const TileIcon = tileIcons[tile];
          return (
            <Pressable
              key={tile}
              accessibilityRole="button"
              accessibilityLabel={tileLabels[tile]}
              accessibilityHint={tileHints[tile]}
              onPress={() => onTile(tile, image)}
              style={({ pressed }) => [
                styles.tile,
                {
                  borderRadius: radii.lg,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.hover : colors.surface,
                },
              ]}
            >
              <TileIcon size={20} color={colors.onSurface} strokeWidth={iconStroke.strong} />
              <AppText variant="footnote" numberOfLines={1} maxFontSizeMultiplier={1.3}>
                {tileLabels[tile]}
              </AppText>
            </Pressable>
          );
        })}
      </View>
      {view.rows.length === 0 ? null : (
        <Card>
          <TextRow
            label="Caption"
            value={image.caption}
            placeholder="Add a caption"
            onPress={() => editText("caption")}
          />
          <View style={[styles.sizeRow, { paddingHorizontal: spacing.lg, gap: spacing.md }]}>
            <View style={styles.rowLine}>
              <AppText style={styles.rowLabel}>Width & align</AppText>
              <AppText variant="footnote" color="secondary" numberOfLines={1}>
                {docImageSizeLine(image)}
              </AppText>
            </View>
            <View accessibilityRole="radiogroup" accessibilityLabel="Width" style={styles.presets}>
              {docImageWidthPresets.map((preset) => {
                const selected = preset.widthPercent === image.widthPercent;
                return (
                  <Pressable
                    key={preset.label}
                    accessibilityRole="radio"
                    accessibilityLabel={
                      preset.widthPercent === null ? "Natural width" : `${preset.label} wide`
                    }
                    accessibilityState={{ selected }}
                    onPress={() => onUpdate(image.blockId, { widthPercent: preset.widthPercent })}
                    style={[
                      styles.preset,
                      {
                        borderRadius: radii.sm,
                        borderColor: selected ? colors.onSurface : colors.border,
                        backgroundColor: selected ? colors.selected : "transparent",
                      },
                    ]}
                  >
                    <AppText
                      variant="footnote"
                      numberOfLines={1}
                      maxFontSizeMultiplier={1.3}
                      style={selected ? styles.strong : undefined}
                    >
                      {preset.label}
                    </AppText>
                  </Pressable>
                );
              })}
            </View>
            <SegmentedControl
              accessibilityLabel="Alignment"
              options={docImageAlignmentChoices.map((align) => ({
                value: align,
                label: docImageAlignmentLabels[align],
              }))}
              value={image.align}
              onChange={(align) => onUpdate(image.blockId, { align })}
            />
          </View>
          <TextRow
            label="Alt text"
            value={image.alt}
            placeholder="Describe the image"
            onPress={() => editText("alt")}
          />
        </Card>
      )}
      {(problem ?? notice) === null ? null : (
        <View accessibilityRole="alert">
          <AppText variant="footnote" color="problem">
            {problem ?? notice}
          </AppText>
        </View>
      )}
      {view.canDelete ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Delete image"
          onPress={() => onDelete(image.blockId)}
          style={({ pressed }) => [
            styles.delete,
            {
              borderRadius: radii.lg,
              borderColor: colors.border,
              backgroundColor: pressed ? colors.hover : colors.surface,
            },
          ]}
        >
          <Trash2 size={18} color={colors.problem} strokeWidth={iconStroke.strong} />
          <AppText style={[styles.strong, { color: colors.problem }]}>Delete image</AppText>
        </Pressable>
      ) : null}
    </View>
  );
}

/** A row of the card that edits a text: its name, what it says now, and a chevron. */
function TextRow({
  label,
  value,
  placeholder,
  onPress,
}: {
  readonly label: string;
  readonly value: string;
  readonly placeholder: string;
  readonly onPress: () => void;
}) {
  const { colors, spacing } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={value === "" ? label : `${label}: ${value}`}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        { paddingHorizontal: spacing.lg },
        pressed && { backgroundColor: colors.hover },
      ]}
    >
      <View style={styles.rowText}>
        <AppText style={styles.rowLabel}>{label}</AppText>
        <AppText variant="footnote" color="secondary" numberOfLines={2}>
          {value === "" ? placeholder : value}
        </AppText>
      </View>
      <ChevronRight size={16} color={colors.secondary} strokeWidth={iconStroke.chevron} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  tiles: { flexDirection: "row", gap: 8 },
  // Paper I4: equal tiles, an icon over its word, 72 points tall.
  tile: {
    flex: 1,
    minWidth: 0,
    minHeight: 72,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 4,
  },
  row: { minHeight: 56, flexDirection: "row", alignItems: "center", gap: 12 },
  rowText: { flex: 1, minWidth: 0, paddingVertical: 10 },
  rowLabel: { fontWeight: "600" },
  rowLine: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: 12,
  },
  sizeRow: { paddingVertical: 12 },
  presets: { flexDirection: "row", gap: 6 },
  preset: {
    flex: 1,
    minWidth: 0,
    minHeight: 34,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 2,
  },
  delete: {
    minHeight: 48,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  strong: { fontWeight: "600" },
});

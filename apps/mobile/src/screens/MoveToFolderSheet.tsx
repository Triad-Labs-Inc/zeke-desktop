import { Pressable, StyleSheet, View } from "react-native";
import { docTitleOf } from "../lib/docsListModel.ts";
import { moveTargetsOf, type PlaceFolder } from "../lib/spacesModel.ts";
import type { Doc } from "../lib/wire.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { CheckMark } from "../ui/CheckMark.tsx";
import { Divider } from "../ui/Divider.tsx";
import { FileText, Folder, Plus } from "../ui/icons.ts";
import { Sheet } from "../ui/Sheet.tsx";

/**
 * Move to folder (board M9): the doc's name, then "Not in a folder" and
 * the folders of its place (Personal, or its Space), the doc's own one
 * checked, and New folder, which makes one and moves the doc into it.
 */
export function MoveToFolderSheet({
  doc,
  folders,
  onMove,
  onNewFolder,
  onClose,
}: {
  /** The doc to move; `null` hides the sheet. */
  readonly doc: Doc | null;
  readonly folders: ReadonlyArray<PlaceFolder>;
  readonly onMove: (doc: Doc, folderId: string | null) => void;
  readonly onNewFolder: (doc: Doc) => void;
  readonly onClose: () => void;
}) {
  const { colors, spacing } = useTheme();
  const targets = doc === null ? [] : moveTargetsOf(doc, folders);
  return (
    <Sheet visible={doc !== null} title="Move to folder" onClose={onClose}>
      <AppText variant="footnote" color="secondary" numberOfLines={1}>
        {doc === null ? "" : docTitleOf(doc.title)}
      </AppText>
      <View>
        {targets.map((target) => (
          <View key={target.folderId ?? "none"}>
            <Pressable
              accessibilityRole="radio"
              accessibilityLabel={target.name}
              accessibilityState={{ checked: target.current }}
              onPress={() => {
                if (doc === null) {
                  return;
                }
                if (target.current) {
                  onClose();
                } else {
                  onMove(doc, target.folderId);
                }
              }}
              style={({ pressed }) => [
                styles.row,
                { gap: spacing.md, backgroundColor: pressed ? colors.hover : "transparent" },
              ]}
            >
              <View style={styles.icon}>
                {target.folderId === null ? (
                  <FileText size={18} color={colors.secondary} strokeWidth={iconStroke.regular} />
                ) : (
                  <Folder size={18} color={colors.secondary} strokeWidth={iconStroke.regular} />
                )}
              </View>
              <AppText numberOfLines={1} style={styles.fill}>
                {target.name}
              </AppText>
              <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                <CheckMark checked={target.current} color="primary" />
              </View>
            </Pressable>
            <Divider />
          </View>
        ))}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="New folder"
          onPress={() => {
            if (doc !== null) {
              onNewFolder(doc);
            }
          }}
          style={({ pressed }) => [
            styles.row,
            { gap: spacing.md, backgroundColor: pressed ? colors.hover : "transparent" },
          ]}
        >
          <View style={styles.icon}>
            <Plus size={18} color={colors.onSurface} strokeWidth={iconStroke.regular} />
          </View>
          <AppText style={styles.fill}>New folder</AppText>
        </Pressable>
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  row: { flexDirection: "row", alignItems: "center", minHeight: 52 },
  icon: { width: 24, alignItems: "center" },
});

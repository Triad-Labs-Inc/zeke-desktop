import type { DocKind } from "@zeke/shared/docRules";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { RowLine } from "../lib/spacesModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";
import { Folder } from "./icons.ts";
import { KindTile } from "./KindTile.tsx";

/**
 * The rows of docs and folders in the Spaces tab, Personal, a Space and
 * Shared with me: a 40 tile, the name over a quiet line, and when it last
 * changed at the right end.
 */

const tileSize = 40;

/** One quiet line where a list has nothing. */
export function DocsQuietLine({ children }: { readonly children: string }) {
  const { spacing } = useTheme();
  return (
    <AppText
      variant="footnote"
      color="secondary"
      style={{ paddingHorizontal: spacing.gutter, paddingVertical: spacing.sm }}
    >
      {children}
    </AppText>
  );
}

/**
 * A row's quiet line, then how many are here in green: "Slides · Q1
 * planning · 2 here". Nothing at all when there is nothing to say yet.
 */
export function QuietLine({ line }: { readonly line: RowLine }) {
  if (line.detail === "" && line.live === null) {
    return null;
  }
  return (
    <AppText variant="footnote" color="secondary" numberOfLines={1}>
      {line.detail}
      {line.live === null ? null : (
        <AppText variant="footnote" color="online">{` · ${line.live}`}</AppText>
      )}
    </AppText>
  );
}

function ListRow({
  tile,
  title,
  line,
  when,
  unsent = false,
  hint,
  actionsLabel,
  onPress,
  onLongPress,
}: {
  readonly tile: ReactNode;
  readonly title: string;
  readonly line: RowLine;
  readonly when: string;
  readonly unsent?: boolean;
  /** What a tap does, when the row's name does not say. */
  readonly hint?: string;
  readonly actionsLabel: string;
  readonly onPress: () => void;
  /** Its actions; missing when it has none. */
  readonly onLongPress?: (() => void) | undefined;
}) {
  const { colors, spacing } = useTheme();
  const spoken = [title, line.detail, line.live, when, unsent ? "not synced yet" : ""];
  const hints = [hint, onLongPress === undefined ? undefined : "Press and hold for more"];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={spoken.filter(Boolean).join(", ")}
      accessibilityHint={hints.filter(Boolean).join(". ")}
      {...(onLongPress === undefined
        ? {}
        : {
            accessibilityActions: [{ name: "longpress", label: actionsLabel }],
            onAccessibilityAction: () => onLongPress(),
            onLongPress,
          })}
      delayLongPress={300}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        {
          paddingHorizontal: spacing.gutter,
          backgroundColor: pressed ? colors.hover : "transparent",
        },
      ]}
    >
      {tile}
      <View style={styles.text}>
        <AppText numberOfLines={1} style={styles.title}>
          {title}
        </AppText>
        <QuietLine line={line} />
      </View>
      {unsent ? <View style={[styles.dot, { backgroundColor: colors.secondary }]} /> : null}
      {when === "" ? null : (
        <AppText variant="caption" color="secondary" style={styles.when}>
          {when}
        </AppText>
      )}
    </Pressable>
  );
}

/**
 * A doc, deck, sheet or whiteboard: opens it; pressing and holding offers
 * its actions. A quiet dot says edits made here have not reached the
 * server yet.
 */
export function DocKindRow({
  kind,
  ...row
}: {
  readonly kind: DocKind;
  readonly title: string;
  readonly line: RowLine;
  readonly when: string;
  readonly unsent: boolean;
  readonly onPress: () => void;
  readonly onLongPress?: (() => void) | undefined;
}) {
  return (
    <ListRow {...row} tile={<KindTile kind={kind} size={tileSize} />} actionsLabel="Actions" />
  );
}

/** A folder of Personal or of a Space: opens it; pressing and holding offers its actions. */
export function FolderRow(row: {
  readonly title: string;
  readonly line: RowLine;
  readonly when: string;
  readonly onPress: () => void;
  readonly onLongPress?: (() => void) | undefined;
}) {
  const { colors } = useTheme();
  return (
    <ListRow
      {...row}
      hint="Opens the folder"
      actionsLabel="Folder actions"
      tile={
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[styles.tile, { backgroundColor: colors.surfaceMuted }]}
        >
          <Folder size={18} color={colors.secondary} strokeWidth={iconStroke.regular} />
        </View>
      }
    />
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 62, paddingVertical: 11 },
  tile: {
    width: tileSize,
    height: tileSize,
    borderRadius: 11,
    alignItems: "center",
    justifyContent: "center",
  },
  text: { flex: 1, minWidth: 0, gap: 2 },
  title: { fontWeight: "500" },
  when: { fontWeight: "400", letterSpacing: 0 },
  dot: { width: 6, height: 6, borderRadius: 3 },
});

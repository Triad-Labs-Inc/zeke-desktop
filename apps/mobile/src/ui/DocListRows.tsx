import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { DocSharedPerson } from "../lib/wire.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";
import { Avatar } from "./Avatar.tsx";
import { KindTile } from "./KindTile.tsx";
import type { DocKind } from "@zeke/shared/docRules";
import { ChevronDown, ChevronRight, FileText, Presentation, StickyNote, Table2 } from "./icons.ts";

/**
 * The rows of the Docs tab, from board M1: 44 high, a 16 chevron slot, a
 * 24 icon slot, the name, and a 56 slot at the right end for a count,
 * faces or the quiet dot, so every column lines up. A doc inside a folder
 * or a channel starts 52 in, under its group's name.
 */

const rowHeight = 44;
const nestedInset = 52;

/** A section's heading: PRIVATE, SHARED. */
export function DocsSectionLabel({
  label,
  first,
}: {
  readonly label: string;
  readonly first: boolean;
}) {
  const { spacing } = useTheme();
  return (
    <View
      accessibilityRole="header"
      style={{
        paddingHorizontal: spacing.lg,
        paddingTop: first ? spacing.md : spacing.lg,
        paddingBottom: 6,
      }}
    >
      <AppText variant="label" color="secondary" style={styles.upper}>
        {label}
      </AppText>
    </View>
  );
}

/** One quiet line where a section has nothing. */
export function DocsQuietLine({ children }: { readonly children: string }) {
  const { spacing } = useTheme();
  return (
    <AppText
      variant="footnote"
      color="secondary"
      style={{ paddingLeft: nestedInset, paddingRight: spacing.lg, paddingVertical: spacing.sm }}
    >
      {children}
    </AppText>
  );
}

/**
 * One doc: opens it; pressing and holding offers its actions. A quiet dot
 * says edits made here have not reached the server yet; a doc shared with
 * people shows their faces.
 */
export function DocListRow({
  title,
  kind = "doc",
  nested,
  unsent,
  faces = [],
  onPress,
  onLongPress,
}: {
  readonly title: string;
  /** A deck's or sheet's icon is its kind's, in its kind's color. */
  readonly kind?: DocKind;
  readonly nested: boolean;
  readonly unsent: boolean;
  readonly faces?: ReadonlyArray<DocSharedPerson>;
  readonly onPress: () => void;
  /** Its actions; missing when it has none. */
  readonly onLongPress?: () => void;
}) {
  const { colors, spacing } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={unsent ? `${title}, not synced yet` : title}
      {...(onLongPress === undefined
        ? {}
        : {
            accessibilityHint: "Press and hold for more",
            accessibilityActions: [{ name: "longpress", label: "Doc actions" }],
            onAccessibilityAction: () => onLongPress(),
            onLongPress,
          })}
      delayLongPress={300}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        nested
          ? { paddingLeft: nestedInset, paddingRight: spacing.lg, gap: spacing.md }
          : { paddingHorizontal: spacing.lg, gap: spacing.sm },
        { backgroundColor: pressed ? colors.hover : "transparent" },
      ]}
    >
      {nested ? null : <View style={styles.chevronSlot} />}
      <View style={styles.iconSlot}>
        {kind === "slides" ? (
          <Presentation size={18} color={colors.slides} strokeWidth={iconStroke.regular} />
        ) : kind === "sheets" ? (
          <Table2 size={18} color={colors.sheets} strokeWidth={iconStroke.regular} />
        ) : kind === "whiteboard" ? (
          <StickyNote size={18} color={colors.whiteboard} strokeWidth={iconStroke.regular} />
        ) : (
          <FileText size={18} color={colors.secondary} strokeWidth={iconStroke.regular} />
        )}
      </View>
      <AppText numberOfLines={1} style={[styles.name, nested ? null : styles.namePad]}>
        {title}
      </AppText>
      <View style={styles.trailing} importantForAccessibility="no-hide-descendants">
        {faces.map((person, index) => (
          <View key={person.userId} style={index === 0 ? null : styles.stacked}>
            <Avatar name={person.name} tintKey={person.userId} size={22} shape="circle" />
          </View>
        ))}
        {unsent ? <View style={[styles.dot, { backgroundColor: colors.secondary }]} /> : null}
      </View>
    </Pressable>
  );
}

/**
 * A group that opens and closes: a folder, or a channel's docs. Its row
 * is the chevron, the icon and the name, with how many docs it holds.
 */
export function DocGroupRow({
  icon,
  name,
  spokenName = name,
  count,
  open,
  onToggle,
  onLongPress,
  children,
}: {
  readonly icon: ReactNode;
  readonly name: string;
  /** What VoiceOver reads for the name, as the icon says it: "#launch", "eng-leads, private channel". */
  readonly spokenName?: string;
  readonly count: number;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly onLongPress?: () => void;
  readonly children: ReactNode;
}) {
  const { colors, spacing } = useTheme();
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${spokenName}, ${count === 1 ? "1 doc" : `${count} docs`}`}
        accessibilityState={{ expanded: open }}
        {...(onLongPress === undefined
          ? {}
          : {
              accessibilityHint: "Press and hold for more",
              accessibilityActions: [{ name: "longpress", label: "Folder actions" }],
              onAccessibilityAction: () => onLongPress(),
              onLongPress,
            })}
        delayLongPress={300}
        onPress={onToggle}
        style={({ pressed }) => [
          styles.row,
          {
            paddingHorizontal: spacing.lg,
            gap: spacing.sm,
            backgroundColor: pressed ? colors.hover : "transparent",
          },
        ]}
      >
        <View style={styles.chevronSlot}>
          <Chevron size={16} color={colors.secondary} strokeWidth={iconStroke.chevron} />
        </View>
        <View style={styles.iconSlot}>{icon}</View>
        <AppText numberOfLines={1} style={[styles.name, styles.namePad]}>
          {name}
        </AppText>
        <AppText variant="footnote" color="secondary" style={styles.count}>
          {String(count)}
        </AppText>
      </Pressable>
      {open ? children : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", height: rowHeight },
  chevronSlot: { width: 16, height: 16, alignItems: "center", justifyContent: "center" },
  iconSlot: { width: 24, height: 24, alignItems: "center", justifyContent: "center" },
  name: { flex: 1, minWidth: 0 },
  namePad: { paddingLeft: 4 },
  trailing: { width: 56, flexDirection: "row", alignItems: "center", justifyContent: "flex-end" },
  count: { width: 56, textAlign: "right", fontSize: 14, lineHeight: 20 },
  stacked: { marginLeft: -6 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  upper: { textTransform: "uppercase" },
  kindRow: { flexDirection: "row", alignItems: "center", minHeight: 60, paddingVertical: 8 },
  kindText: { flex: 1, minWidth: 0, gap: 1 },
  kindTitle: { fontWeight: "500" },
});

/**
 * A doc, deck, sheet or whiteboard with its kind's tile (the Spaces hub's Recent and a
 * Space's list): the title, a quiet line of where it is and when it
 * changed, and the unsent dot. Pressing and holding offers its actions.
 */
export function DocKindRow({
  title,
  kind,
  detail,
  unsent,
  onPress,
  onLongPress,
}: {
  readonly title: string;
  readonly kind: DocKind;
  readonly detail: string;
  readonly unsent: boolean;
  readonly onPress: () => void;
  readonly onLongPress?: () => void;
}) {
  const { colors, spacing } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${kindSpoken[kind]}, ${detail}${unsent ? ", not synced yet" : ""}`}
      {...(onLongPress === undefined
        ? {}
        : {
            accessibilityHint: "Press and hold for more",
            accessibilityActions: [{ name: "longpress", label: "Actions" }],
            onAccessibilityAction: () => onLongPress(),
            onLongPress,
          })}
      delayLongPress={300}
      onPress={onPress}
      style={({ pressed }) => [
        styles.kindRow,
        {
          paddingHorizontal: spacing.lg,
          gap: spacing.md,
          backgroundColor: pressed ? colors.hover : "transparent",
        },
      ]}
    >
      <KindTile kind={kind} />
      <View style={styles.kindText}>
        <AppText numberOfLines={1} style={styles.kindTitle}>
          {title}
        </AppText>
        <AppText variant="footnote" color="secondary" numberOfLines={1}>
          {detail}
        </AppText>
      </View>
      {unsent ? <View style={[styles.dot, { backgroundColor: colors.secondary }]} /> : null}
    </Pressable>
  );
}

const kindSpoken: Readonly<Record<DocKind, string>> = {
  doc: "doc",
  slides: "slides",
  sheets: "sheet",
  whiteboard: "whiteboard",
};

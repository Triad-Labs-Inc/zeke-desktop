import { type ReactNode, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from "react-native";
import {
  type ConversationDocRow,
  type ConversationDocs,
  docRowDetail,
  docsTabHeading,
  docTitleOf,
} from "../lib/docsListModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Banner } from "../ui/Banner.tsx";
import { FileText, Lock, Plus, Users } from "../ui/icons.ts";
import { useMinuteClock } from "../ui/useMinuteClock.ts";
import { ShareADocSheet } from "./ShareADocSheet.tsx";
import { useDocActions } from "./useDocActions.ts";

export type ConversationTab = "messages" | "docs";

/**
 * The tab bar under a channel's, a one-to-one's or the notes' header
 * (board M16): Messages, and Docs with how many.
 */
export function ConversationTabs({
  tab,
  count,
  onSelect,
}: {
  readonly tab: ConversationTab;
  readonly count: number;
  readonly onSelect: (tab: ConversationTab) => void;
}) {
  const { colors, radii, spacing } = useTheme();
  const item = (value: ConversationTab, label: string, badge?: number) => {
    const selected = tab === value;
    return (
      <Pressable
        accessibilityRole="tab"
        accessibilityLabel={badge !== undefined && badge > 0 ? `${label}, ${badge}` : label}
        accessibilityState={{ selected }}
        hitSlop={tabHitSlop}
        onPress={() => onSelect(value)}
        style={[
          styles.tab,
          { gap: 6, borderBottomColor: selected ? colors.onSurface : "transparent" },
        ]}
      >
        <AppText
          variant="callout"
          color={selected ? "onSurface" : "secondary"}
          style={selected ? styles.bold : null}
        >
          {label}
        </AppText>
        {badge !== undefined && badge > 0 ? (
          <View
            style={[styles.badge, { backgroundColor: colors.surfaceMuted, borderRadius: radii.lg }]}
          >
            <AppText variant="caption" color="secondary">
              {String(badge)}
            </AppText>
          </View>
        ) : null}
      </Pressable>
    );
  };
  return (
    <View
      accessibilityRole="tablist"
      style={[
        styles.tabs,
        { paddingHorizontal: spacing.lg, gap: spacing.xl, borderBottomColor: colors.border },
      ]}
    >
      {item("messages", "Messages")}
      {item("docs", "Docs", count)}
    </View>
  );
}

/**
 * What the Docs tab shows in place of the messages (boards M16, A5–A7):
 * the docs shared with the channel or between the two people, each with
 * who shared it, when it changed and the role it gives; or, in the notes,
 * every doc the person made, Private then Shared, with New doc. A
 * channel's or a one-to-one's list starts with "Share a doc" for the
 * person's own docs not shared there yet, while online.
 * `notices` are the screen's banners that hold for docs too (offline, a
 * list that failed to load).
 */
export function ConversationDocsTab({
  docs,
  loading,
  online,
  notices,
}: {
  readonly docs: ConversationDocs;
  /** The docs list has not loaded yet: the notes say nothing of having none. */
  readonly loading: boolean;
  /** Whether the workspace is reachable: "Share a doc" hides while it is not. */
  readonly online: boolean;
  readonly notices?: ReactNode;
}) {
  const { colors, radii, spacing } = useTheme();
  const now = useMinuteClock();
  const actions = useDocActions();
  const [sharing, setSharing] = useState(false);
  const canShareADoc = docs.kind !== "notes" && online && docs.shareable.length > 0;
  // The sheet closes once "Share a doc" goes (offline, or nothing left to share),
  // and stays closed when it comes back.
  const [couldShareADoc, setCouldShareADoc] = useState(canShareADoc);
  if (couldShareADoc !== canShareADoc) {
    setCouldShareADoc(canShareADoc);
    if (!canShareADoc) setSharing(false);
  }
  const newDoc = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="New doc"
      accessibilityState={{ disabled: actions.creating }}
      disabled={actions.creating}
      hitSlop={newDocHitSlop}
      onPress={() => void actions.newDoc(null)}
      style={({ pressed }) => [
        styles.newDoc,
        {
          gap: spacing.xs,
          borderRadius: radii.md,
          borderColor: colors.border,
          paddingHorizontal: spacing.md,
          backgroundColor: pressed ? colors.hover : colors.surface,
          opacity: actions.creating ? 0.6 : 1,
        },
      ]}
    >
      <Plus size={14} color={colors.onSurface} strokeWidth={iconStroke.regular} />
      <AppText variant="footnote">New doc</AppText>
    </Pressable>
  );
  return (
    <ScrollView
      accessibilityLabel="Docs"
      contentContainerStyle={{ paddingTop: spacing.md, paddingBottom: spacing.xl }}
    >
      {notices === undefined && actions.problem === null ? null : (
        <View style={{ paddingHorizontal: spacing.lg, paddingBottom: spacing.sm, gap: spacing.sm }}>
          {notices}
          {actions.problem === null ? null : (
            <Banner
              tone="problem"
              message={actions.problem}
              actionLabel="Dismiss"
              onAction={actions.dismissProblem}
            />
          )}
        </View>
      )}
      {docs.kind === "notes" && docs.count === 0 && loading ? (
        <ActivityIndicator
          accessibilityLabel="Loading docs"
          color={colors.secondary}
          style={{ marginTop: spacing.xl }}
        />
      ) : docs.kind === "notes" && docs.count === 0 ? (
        <View style={{ paddingHorizontal: spacing.lg, gap: spacing.md, alignItems: "flex-start" }}>
          <AppText variant="footnote" color="secondary">
            No docs yet.
          </AppText>
          {newDoc}
        </View>
      ) : (
        <>
          <View
            style={[
              styles.headingRow,
              { paddingHorizontal: spacing.lg, paddingBottom: spacing.sm },
            ]}
          >
            <AppText variant="footnote" color="secondary" style={styles.fill}>
              {docsTabHeading(docs)}
            </AppText>
            {docs.kind === "notes" ? newDoc : null}
          </View>
          {docs.kind === "notes" ? (
            <>
              {docs.privateRows.length === 0 ? null : (
                <>
                  <SectionLabel icon="private" label="Private" />
                  <Rows
                    rows={docs.privateRows}
                    now={now}
                    showOwner={false}
                    onOpen={actions.openDoc}
                  />
                </>
              )}
              {docs.sharedRows.length === 0 ? null : (
                <>
                  <SectionLabel icon="shared" label="Shared" />
                  <Rows
                    rows={docs.sharedRows}
                    now={now}
                    showOwner={false}
                    onOpen={actions.openDoc}
                  />
                </>
              )}
            </>
          ) : (
            <>
              {canShareADoc ? <ShareADocRow onPress={() => setSharing(true)} /> : null}
              <Rows rows={docs.rows} now={now} showOwner onOpen={actions.openDoc} />
              <ShareADocSheet
                place={docs.place}
                shareable={docs.shareable}
                visible={sharing && canShareADoc}
                onClose={() => setSharing(false)}
              />
            </>
          )}
        </>
      )}
    </ScrollView>
  );
}

/** "Share a doc" (board M16): opens the sheet of the person's own docs to share here. */
function ShareADocRow({ onPress }: { readonly onPress: () => void }) {
  const { colors, spacing } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Share a doc"
      onPress={onPress}
      style={({ pressed }) => [
        styles.shareRow,
        {
          paddingHorizontal: spacing.lg,
          gap: spacing.md,
          borderTopColor: colors.border,
          backgroundColor: pressed ? colors.hover : "transparent",
        },
      ]}
    >
      <View style={[styles.shareIcon, { borderColor: colors.border }]}>
        <Plus size={18} color={colors.onSurface} strokeWidth={iconStroke.strong} />
      </View>
      <AppText numberOfLines={1} style={styles.fill}>
        Share a doc
      </AppText>
    </Pressable>
  );
}

function SectionLabel({
  icon,
  label,
}: {
  readonly icon: "private" | "shared";
  readonly label: string;
}) {
  const { colors, spacing } = useTheme();
  const Glyph = icon === "private" ? Lock : Users;
  return (
    <View
      accessibilityRole="header"
      style={[
        styles.headingRow,
        {
          paddingHorizontal: spacing.lg,
          paddingTop: spacing.md,
          paddingBottom: spacing.sm,
          gap: 6,
        },
      ]}
    >
      <Glyph size={12} color={colors.secondary} strokeWidth={iconStroke.strong} />
      <AppText variant="caption" color="secondary">
        {label}
      </AppText>
    </View>
  );
}

/** A list's rows: each opens its doc. */
function Rows({
  rows,
  now,
  showOwner,
  onOpen,
}: {
  readonly rows: ReadonlyArray<ConversationDocRow>;
  readonly now: number;
  /** Whether each row says whose doc it is (a channel's or a one-to-one's list). */
  readonly showOwner: boolean;
  readonly onOpen: (docId: string) => void;
}) {
  const { colors, radii, spacing } = useTheme();
  return (
    <View style={[styles.rows, { borderTopColor: colors.border }]}>
      {rows.map(({ doc, audience }) => {
        const title = docTitleOf(doc.title);
        const detail = docRowDetail(doc, now, { showOwner });
        return (
          <Pressable
            key={doc.id}
            accessibilityRole="button"
            accessibilityLabel={`${title}, ${detail}, ${audience}`}
            onPress={() => onOpen(doc.id)}
            style={({ pressed }) => [
              styles.row,
              {
                paddingHorizontal: spacing.lg,
                gap: spacing.md,
                borderBottomColor: colors.border,
                backgroundColor: pressed ? colors.hover : "transparent",
              },
            ]}
          >
            <View
              style={[
                styles.tile,
                { borderRadius: radii.md, backgroundColor: colors.surfaceMuted },
              ]}
            >
              <FileText size={18} color={colors.onSurface} strokeWidth={iconStroke.regular} />
            </View>
            <View style={styles.words}>
              <AppText variant="callout" numberOfLines={1} style={styles.bold}>
                {title}
              </AppText>
              <AppText variant="caption" color="secondary" numberOfLines={1}>
                {detail}
              </AppText>
            </View>
            <AppText variant="footnote" color="secondary" numberOfLines={1} style={styles.audience}>
              {audience}
            </AppText>
          </Pressable>
        );
      })}
    </View>
  );
}

/** The tabs are 40pt tall and the New doc button 30pt: each reaches 44pt to the touch. */
const tabHitSlop = { top: 2, bottom: 2, left: 8, right: 8 } as const;
const newDocHitSlop = { top: 7, bottom: 7, left: 4, right: 4 } as const;

const styles = StyleSheet.create({
  fill: { flex: 1 },
  bold: { fontWeight: "600" },
  tabs: {
    flexDirection: "row",
    height: 40,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tab: { flexDirection: "row", alignItems: "center", borderBottomWidth: 2 },
  badge: { paddingHorizontal: 6, paddingVertical: 1 },
  headingRow: { flexDirection: "row", alignItems: "center" },
  newDoc: {
    flexDirection: "row",
    alignItems: "center",
    height: 30,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  rows: { borderTopWidth: StyleSheet.hairlineWidth },
  shareRow: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 56,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  shareIcon: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth * 2,
    alignItems: "center",
    justifyContent: "center",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 68,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tile: { width: 36, height: 36, alignItems: "center", justifyContent: "center" },
  words: { flex: 1, minWidth: 0, gap: 2 },
  audience: { maxWidth: 140, textAlign: "right" },
});

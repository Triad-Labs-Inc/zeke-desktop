import type { DocKind } from "@zeke/shared/docRules";
import { useFocusEffect, useRouter } from "expo-router";
import { type ReactElement, useCallback, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import {
  changedAgo,
  type DocKindFilter,
  docKindFilters,
  docPlaceLabel,
  type DocsTree,
  docsChannelsOf,
  docsOfKind,
  docsTree,
  docTitleOf,
  hasDocActions,
  recentDocsOf,
  sharedFacesOf,
  sortedSpaces,
  spacePath,
  spaceSummaryLine,
  unsentMissingDocIds,
} from "../../src/lib/docsListModel.ts";
import type { Doc, SpaceSummary } from "../../src/lib/wire.ts";
import { MoveToFolderSheet } from "../../src/screens/MoveToFolderSheet.tsx";
import { useDocActions } from "../../src/screens/useDocActions.ts";
import {
  useDocsList,
  useSpaces,
  useWorkspace,
  useWorkspaceRole,
} from "../../src/state/AppSessionProvider.tsx";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../../src/theme/tokens.ts";
import { askForText } from "../../src/ui/actionMenu.ts";
import { AppText } from "../../src/ui/AppText.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { Card } from "../../src/ui/Card.tsx";
import { CompactSheet } from "../../src/ui/CompactSheet.tsx";
import { Disclosure } from "../../src/ui/Disclosure.tsx";
import {
  DocGroupRow,
  DocKindRow,
  DocListRow,
  DocsQuietLine,
  DocsSectionLabel,
} from "../../src/ui/DocListRows.tsx";
import { FilterPills } from "../../src/ui/FilterPills.tsx";
import { dockClearance } from "../../src/ui/FloatingDock.tsx";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  Hash,
  Layers,
  Lock,
  Plus,
} from "../../src/ui/icons.ts";
import { KindTile } from "../../src/ui/KindTile.tsx";
import { RoundIconButton } from "../../src/ui/RoundIconButton.tsx";
import { SheetActions } from "../../src/ui/SheetActions.tsx";
import { SmallButton } from "../../src/ui/SmallButton.tsx";
import { useMinuteClock } from "../../src/ui/useMinuteClock.ts";
import { YouAvatarButton } from "../../src/ui/YouAvatarButton.tsx";

/**
 * Spaces: the calm shell's hub for every document the person has. Its
 * pills keep one kind (All · Docs · Slides · Sheets); under them, the
 * Spaces they are in (each opening onto its home), the most recently
 * changed documents, then Private (with the person's
 * folders) and Shared, each folding away, and Not synced while a doc the
 * list lost still has unsent edits. + makes a doc, deck, sheet, whiteboard, Space or
 * folder; pressing and holding a doc or a folder offers its actions.
 */
export default function Spaces() {
  const { colors, spacing } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { docsList, actions } = useDocsList();
  const { spaces, actions: spaceActions } = useSpaces();
  const { workspace } = useWorkspace();
  const role = useWorkspaceRole();
  const docActions = useDocActions();
  const now = useMinuteClock();
  const [filter, setFilter] = useState<DocKindFilter>("all");
  const [newOpen, setNewOpen] = useState(false);
  /** What New does once its sheet has closed: a prompt cannot open over it. */
  const afterNew = useRef<(() => void) | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [spaceProblem, setSpaceProblem] = useState<string | null>(null);
  /** Sections, folders and channel groups the person closed on this screen; all start open. */
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());

  // A doc screen closing may have sent, or kept, edits: the quiet dots follow.
  useFocusEffect(
    useCallback(() => {
      void actions.refreshUnsent();
    }, [actions]),
  );

  const shownDocs = useMemo(() => docsOfKind(docsList.docs, filter), [docsList.docs, filter]);
  const tree = docsTree(shownDocs, docsList.folders, docsChannelsOf(workspace.channels));
  const recent = useMemo(() => recentDocsOf(docsList.docs, filter), [docsList.docs, filter]);
  const orderedSpaces = useMemo(() => sortedSpaces(spaces.spaces), [spaces.spaces]);
  const unsent = new Set(docsList.unsentDocIds);
  const unsentMissing = unsentMissingDocIds(docsList.docs, docsList.unsentDocIds);
  const viewerId = workspace.accountId ?? "";
  const loading =
    docsList.status !== "ready" && docsList.docs.length === 0 && spaces.spaces.length === 0;
  const failedEmpty =
    docsList.problem !== null &&
    docsList.docs.length === 0 &&
    docsList.folders.length === 0 &&
    spaces.spaces.length === 0;

  const toggle = (key: string) =>
    setClosed((keys) => {
      const next = new Set(keys);
      if (!next.delete(key)) {
        next.add(key);
      }
      return next;
    });

  const docRow = (doc: Doc, nested: boolean, faces = false) => (
    <DocListRow
      key={doc.id}
      title={docTitleOf(doc.title)}
      kind={doc.kind}
      nested={nested}
      unsent={unsent.has(doc.id)}
      faces={faces ? sharedFacesOf(doc, viewerId) : []}
      onPress={() => docActions.openDoc(doc.id)}
      {...(hasDocActions(doc, role) ? { onLongPress: () => docActions.showDocMenu(doc) } : {})}
    />
  );

  const pullToRefresh = () => {
    setRefreshing(true);
    void Promise.all([actions.refresh(), spaceActions.refresh()]).finally(() =>
      setRefreshing(false),
    );
  };

  /** Closes New, then runs `then` once its sheet is gone. */
  const fromNew = (then: () => void) => {
    afterNew.current = then;
    setNewOpen(false);
  };

  const newSpace = () =>
    askForText({
      title: "New space",
      message: "A space shares its docs, decks, sheets and whiteboards with everyone you add.",
      submitLabel: "Create",
      onSubmit: (name) => {
        void spaceActions.createSpace(name).then((made) => {
          setSpaceProblem(made.ok ? null : made.problem);
          if (made.ok) {
            router.push(spacePath(made.value.id));
          }
        });
      },
    });

  const newKind = (kind: DocKind) => () => fromNew(() => void docActions.newDoc(null, kind));

  const problem = docActions.problem ?? spaceProblem;
  const listProblem = docsList.problem ?? spaces.problem;

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { paddingHorizontal: spacing.gutter, gap: spacing.sm }]}>
        <AppText variant="display" accessibilityRole="header" style={[styles.fill, styles.title]}>
          Spaces
        </AppText>
        <RoundIconButton
          accessibilityLabel="New"
          accessibilityHint={
            docActions.creating
              ? "A new doc is on its way"
              : "Makes a doc, slides, a sheet, a whiteboard, a space or a folder"
          }
          onPress={() => setNewOpen(true)}
        >
          <Plus size={18} color={colors.onSurface} strokeWidth={iconStroke.regular} />
        </RoundIconButton>
        <YouAvatarButton />
      </View>

      {(listProblem === null || failedEmpty) && problem === null ? null : (
        <View
          style={{ paddingHorizontal: spacing.gutter, paddingBottom: spacing.sm, gap: spacing.sm }}
        >
          {listProblem === null || failedEmpty ? null : (
            <Banner
              tone="offline"
              message={listProblem}
              actionLabel="Try again"
              onAction={() => {
                void actions.refresh();
                void spaceActions.refresh();
              }}
            />
          )}
          {problem === null ? null : (
            <Banner
              tone="problem"
              message={problem}
              actionLabel="Dismiss"
              onAction={() => {
                docActions.dismissProblem();
                setSpaceProblem(null);
              }}
            />
          )}
        </View>
      )}

      <ScrollView
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />}
        contentContainerStyle={{
          paddingTop: spacing.xs,
          paddingBottom: dockClearance(insets.bottom, false),
        }}
      >
        <FilterPills
          accessibilityLabel="Kinds"
          pills={docKindFilters.map((pill) => ({
            key: pill.filter,
            label: pill.label,
            selected: filter === pill.filter,
            onPress: () => setFilter(pill.filter),
            ...(pill.filter === "slides"
              ? { dotColor: colors.slides }
              : pill.filter === "sheets"
                ? { dotColor: colors.sheets }
                : pill.filter === "whiteboard"
                  ? { dotColor: colors.whiteboard }
                  : {}),
          }))}
        />
        {failedEmpty ? (
          <View style={[styles.center, { padding: spacing.xl, gap: spacing.md }]}>
            <AppText color="secondary" align="center">
              {docsList.problem ?? "Zeke couldn't load your docs."}
            </AppText>
            <SmallButton
              label="Try again"
              onPress={() => {
                void actions.refresh();
                void spaceActions.refresh();
              }}
            />
          </View>
        ) : loading ? (
          <ActivityIndicator
            accessibilityLabel="Loading spaces and docs"
            color={colors.secondary}
            style={{ marginTop: spacing.xl }}
          />
        ) : (
          <>
            <HubLabel label="Spaces" />
            <View style={{ paddingHorizontal: spacing.gutter }}>
              {orderedSpaces.length === 0 ? (
                <Card>
                  <View style={[styles.emptySpaces, { padding: spacing.lg, gap: spacing.md }]}>
                    <View style={[styles.spaceTile, { backgroundColor: colors.surfaceMuted }]}>
                      <Layers size={18} color={colors.secondary} strokeWidth={iconStroke.regular} />
                    </View>
                    <View style={styles.fill}>
                      <AppText style={styles.strong}>No spaces yet</AppText>
                      <AppText variant="footnote" color="secondary">
                        Share docs, decks, sheets and whiteboards with a team in one place.
                      </AppText>
                    </View>
                    <SmallButton label="New space" onPress={newSpace} />
                  </View>
                </Card>
              ) : (
                <Card inset={64}>
                  {orderedSpaces.map((space) => (
                    <SpaceRow
                      key={space.id}
                      space={space}
                      summary={spaceSummaryLine(
                        docsList.docs.filter((doc) => doc.spaceId === space.id),
                        space.memberCount,
                      )}
                      onPress={() => router.push(spacePath(space.id))}
                    />
                  ))}
                </Card>
              )}
            </View>

            <HubLabel label="Recent" />
            {recent.length === 0 ? (
              <DocsQuietLine>
                {filter === "all"
                  ? "Docs, decks, sheets and whiteboards you open show here."
                  : "Nothing of this kind yet."}
              </DocsQuietLine>
            ) : (
              recent.map((doc) => {
                const edited = Date.parse(doc.editedAt);
                return (
                  <DocKindRow
                    key={doc.id}
                    title={docTitleOf(doc.title)}
                    kind={doc.kind}
                    detail={[
                      docPlaceLabel(doc, spaces.spaces),
                      Number.isNaN(edited) ? null : changedAgo(edited, now),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                    unsent={unsent.has(doc.id)}
                    onPress={() => docActions.openDoc(doc.id)}
                    {...(hasDocActions(doc, role)
                      ? { onLongPress: () => docActions.showDocMenu(doc) }
                      : {})}
                  />
                );
              })
            )}

            <FoldingSection
              label="Private & folders"
              open={!closed.has("section private")}
              onToggle={() => toggle("section private")}
            >
              <PrivateSection
                tree={tree}
                closed={closed}
                onToggle={toggle}
                docRow={docRow}
                onFolderActions={docActions.showFolderMenu}
              />
            </FoldingSection>
            <FoldingSection
              label="Shared"
              open={!closed.has("section shared")}
              onToggle={() => toggle("section shared")}
            >
              <SharedSection tree={tree} closed={closed} onToggle={toggle} docRow={docRow} />
            </FoldingSection>
            {unsentMissing.length === 0 ? null : (
              <>
                <DocsSectionLabel label="Not synced" first={false} />
                {unsentMissing.map((docId) => (
                  // Its title went with the list: the row names what is left.
                  <DocListRow
                    key={docId}
                    title="Unsent edits"
                    nested={false}
                    unsent
                    onPress={() => docActions.openDoc(docId)}
                  />
                ))}
              </>
            )}
          </>
        )}
      </ScrollView>

      <CompactSheet
        visible={newOpen}
        title="New"
        onClose={() => {
          afterNew.current = null;
          setNewOpen(false);
        }}
        onDismiss={() => {
          const next = afterNew.current;
          afterNew.current = null;
          next?.();
        }}
      >
        <SheetActions
          actions={[
            {
              key: "doc",
              label: "New doc",
              leading: <KindTile kind="doc" size={28} />,
              onPress: newKind("doc"),
            },
            {
              key: "slides",
              label: "New slides",
              leading: <KindTile kind="slides" size={28} />,
              onPress: newKind("slides"),
            },
            {
              key: "sheets",
              label: "New sheet",
              leading: <KindTile kind="sheets" size={28} />,
              onPress: newKind("sheets"),
            },
            {
              key: "whiteboard",
              label: "New whiteboard",
              leading: <KindTile kind="whiteboard" size={28} />,
              onPress: newKind("whiteboard"),
            },
          ]}
        />
        <SheetActions
          actions={[
            { key: "space", label: "New space", Glyph: Layers, onPress: () => fromNew(newSpace) },
            {
              key: "folder",
              label: "New folder",
              Glyph: FolderPlus,
              onPress: () => fromNew(() => docActions.newFolder()),
            },
          ]}
        />
      </CompactSheet>

      <MoveToFolderSheet
        doc={docActions.moving}
        folders={docsList.folders}
        onMove={docActions.moveTo}
        onNewFolder={(doc) => docActions.newFolder((folder) => docActions.moveTo(doc, folder.id))}
        onClose={docActions.closeMove}
      />
    </SafeAreaView>
  );
}

/** A hub section's heading in small capitals, on the shell's gutter. */
function HubLabel({ label }: { readonly label: string }) {
  const { spacing } = useTheme();
  return (
    <View
      accessibilityRole="header"
      style={{ paddingHorizontal: spacing.gutter, paddingTop: spacing.lg, paddingBottom: 6 }}
    >
      <AppText variant="label" color="secondary" style={styles.upper}>
        {label}
      </AppText>
    </View>
  );
}

/** One Space in the hub's card: its tile, name, what it holds and who is in it. */
function SpaceRow({
  space,
  summary,
  onPress,
}: {
  readonly space: SpaceSummary;
  readonly summary: string;
  readonly onPress: () => void;
}) {
  const { colors, spacing } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${space.name}, ${summary}`}
      accessibilityHint="Opens the space"
      onPress={onPress}
      style={({ pressed }) => [
        styles.spaceRow,
        {
          paddingHorizontal: spacing.lg,
          gap: spacing.md,
          backgroundColor: pressed ? colors.hover : "transparent",
        },
      ]}
    >
      <View style={[styles.spaceTile, { backgroundColor: colors.surfaceMuted }]}>
        <Layers size={18} color={colors.onSurface} strokeWidth={iconStroke.regular} />
      </View>
      <View style={styles.spaceText}>
        <AppText numberOfLines={1} style={styles.strong}>
          {space.name}
        </AppText>
        <AppText variant="footnote" color="secondary" numberOfLines={1}>
          {summary}
        </AppText>
      </View>
      <Disclosure />
    </Pressable>
  );
}

/** A section that folds away under its heading: Private & folders, Shared. */
function FoldingSection({
  label,
  open,
  onToggle,
  children,
}: {
  readonly label: string;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly children: ReactElement;
}) {
  const { colors, spacing } = useTheme();
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: open }}
        onPress={onToggle}
        style={({ pressed }) => [
          styles.foldHeader,
          {
            paddingHorizontal: spacing.gutter,
            paddingTop: spacing.lg,
            backgroundColor: pressed ? colors.hover : "transparent",
          },
        ]}
      >
        <AppText variant="label" color="secondary" style={[styles.upper, styles.fill]}>
          {label}
        </AppText>
        <Chevron size={14} color={colors.secondary} strokeWidth={iconStroke.smallChevron} />
      </Pressable>
      {open ? children : null}
    </View>
  );
}

type DocRowOf = (doc: Doc, nested: boolean, faces?: boolean) => ReactElement;

/** Private: the docs in no folder at the top, then the person's folders by name. */
function PrivateSection({
  tree,
  closed,
  onToggle,
  docRow,
  onFolderActions,
}: {
  readonly tree: DocsTree;
  readonly closed: ReadonlySet<string>;
  readonly onToggle: (key: string) => void;
  readonly docRow: DocRowOf;
  readonly onFolderActions: (folder: DocsTree["folders"][number]["folder"]) => void;
}) {
  const { colors } = useTheme();
  const empty = tree.privateDocs.length === 0 && tree.folders.length === 0;
  return (
    <>
      {tree.privateDocs.map((doc) => docRow(doc, false))}
      {tree.folders.map(({ folder, docs }) => {
        const key = `folder ${folder.id}`;
        return (
          <DocGroupRow
            key={key}
            icon={<Folder size={20} color={colors.secondary} strokeWidth={iconStroke.regular} />}
            name={folder.name}
            spokenName={`${folder.name}, folder`}
            count={docs.length}
            open={!closed.has(key)}
            onToggle={() => onToggle(key)}
            onLongPress={() => onFolderActions(folder)}
          >
            {docs.length === 0 ? (
              <DocsQuietLine>No docs in this folder yet.</DocsQuietLine>
            ) : (
              docs.map((doc) => docRow(doc, true))
            )}
          </DocGroupRow>
        );
      })}
      {empty ? <DocsQuietLine>Only you can see the docs here.</DocsQuietLine> : null}
    </>
  );
}

/** Shared: the docs shared with people only, then one group per channel. */
function SharedSection({
  tree,
  closed,
  onToggle,
  docRow,
}: {
  readonly tree: DocsTree;
  readonly closed: ReadonlySet<string>;
  readonly onToggle: (key: string) => void;
  readonly docRow: DocRowOf;
}) {
  const { colors } = useTheme();
  const empty = tree.peopleDocs.length === 0 && tree.channelGroups.length === 0;
  return (
    <>
      {tree.peopleDocs.map((doc) => docRow(doc, false, true))}
      {tree.channelGroups.map(({ channel, docs }) => {
        const key = `channel ${channel.id}`;
        return (
          <DocGroupRow
            key={key}
            icon={
              channel.visibility === "private" ? (
                <Lock size={16} color={colors.secondary} strokeWidth={iconStroke.regular} />
              ) : (
                <Hash size={18} color={colors.secondary} strokeWidth={iconStroke.regular} />
              )
            }
            name={channel.name}
            spokenName={
              channel.visibility === "private"
                ? `${channel.name}, private channel`
                : `#${channel.name}`
            }
            count={docs.length}
            open={!closed.has(key)}
            onToggle={() => onToggle(key)}
          >
            {docs.map((doc) => docRow(doc, true))}
          </DocGroupRow>
        );
      })}
      {empty ? (
        <DocsQuietLine>Docs shared with you or your channels show here.</DocsQuietLine>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", minHeight: 60 },
  title: { fontSize: 26, lineHeight: 32 },
  center: { alignItems: "center", justifyContent: "center" },
  upper: { textTransform: "uppercase" },
  strong: { fontWeight: "600" },
  emptySpaces: { flexDirection: "row", alignItems: "center" },
  spaceRow: { flexDirection: "row", alignItems: "center", minHeight: 64, paddingVertical: 10 },
  spaceTile: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  spaceText: { flex: 1, minWidth: 0, gap: 1 },
  foldHeader: { flexDirection: "row", alignItems: "center", paddingBottom: 6, minHeight: 36 },
});

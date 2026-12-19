import { useFocusEffect } from "expo-router";
import { type ReactElement, useCallback, useState } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import {
  type DocsTree,
  docsChannelsOf,
  docsTree,
  docTitleOf,
  hasDocActions,
  sharedFacesOf,
  unsentMissingDocIds,
} from "../../src/lib/docsListModel.ts";
import type { Doc } from "../../src/lib/wire.ts";
import { MoveToFolderSheet } from "../../src/screens/MoveToFolderSheet.tsx";
import { useDocActions } from "../../src/screens/useDocActions.ts";
import {
  useDocsList,
  useWorkspace,
  useWorkspaceRole,
} from "../../src/state/AppSessionProvider.tsx";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../../src/theme/tokens.ts";
import { AppText } from "../../src/ui/AppText.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { dockClearance } from "../../src/ui/FloatingDock.tsx";
import {
  DocGroupRow,
  DocListRow,
  DocsQuietLine,
  DocsSectionLabel,
} from "../../src/ui/DocListRows.tsx";
import { IconButton } from "../../src/ui/IconButton.tsx";
import { Folder, Hash, Lock, Plus } from "../../src/ui/icons.ts";
import { SmallButton } from "../../src/ui/SmallButton.tsx";

/**
 * Docs (boards M1, M7, M8, M9): Private (its loose docs, then the person's
 * folders, each opening onto its docs: desktop's and the spec's order, not
 * M1's; see `docsListModel.ts`), then Shared (the docs shared with
 * people only, then one group per channel), and Not synced while a doc the
 * list lost still has unsent edits. + offers New doc and New folder;
 * pressing and holding a doc or a folder offers its actions.
 */
export default function Docs() {
  const { colors, spacing } = useTheme();
  const insets = useSafeAreaInsets();
  const { docsList, actions } = useDocsList();
  const { workspace } = useWorkspace();
  const role = useWorkspaceRole();
  const docActions = useDocActions();
  const [refreshing, setRefreshing] = useState(false);
  /** Folders and channel groups the person closed on this screen; all start open. */
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());

  // A doc screen closing may have sent, or kept, edits: the quiet dots follow.
  useFocusEffect(
    useCallback(() => {
      void actions.refreshUnsent();
    }, [actions]),
  );

  const tree = docsTree(docsList.docs, docsList.folders, docsChannelsOf(workspace.channels));
  const unsent = new Set(docsList.unsentDocIds);
  const unsentMissing = unsentMissingDocIds(docsList.docs, docsList.unsentDocIds);
  const viewerId = workspace.accountId ?? "";
  const loading = docsList.status !== "ready" && docsList.docs.length === 0;
  const failedEmpty =
    docsList.problem !== null && docsList.docs.length === 0 && docsList.folders.length === 0;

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
      nested={nested}
      unsent={unsent.has(doc.id)}
      faces={faces ? sharedFacesOf(doc, viewerId) : []}
      onPress={() => docActions.openDoc(doc.id)}
      {...(hasDocActions(doc, role) ? { onLongPress: () => docActions.showDocMenu(doc) } : {})}
    />
  );

  const pullToRefresh = () => {
    setRefreshing(true);
    void actions.refresh().finally(() => setRefreshing(false));
  };

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View
        style={[
          styles.header,
          { paddingLeft: spacing.lg, paddingRight: spacing.sm, borderBottomColor: colors.border },
        ]}
      >
        <AppText variant="title" style={styles.fill}>
          Docs
        </AppText>
        <IconButton
          accessibilityLabel="New doc or folder"
          onPress={docActions.showNewMenu}
          {...(docActions.creating ? { accessibilityHint: "A new doc is on its way" } : {})}
        >
          <Plus size={22} color={colors.onSurface} strokeWidth={iconStroke.regular} />
        </IconButton>
      </View>

      {docsList.problem === null && docActions.problem === null ? null : (
        <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.sm, gap: spacing.sm }}>
          {docsList.problem === null || failedEmpty ? null : (
            <Banner
              tone="offline"
              message={docsList.problem}
              actionLabel="Try again"
              onAction={() => {
                void actions.refresh();
              }}
            />
          )}
          {docActions.problem === null ? null : (
            <Banner
              tone="problem"
              message={docActions.problem}
              actionLabel="Dismiss"
              onAction={docActions.dismissProblem}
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
        {failedEmpty ? (
          <View style={[styles.center, { padding: spacing.xl, gap: spacing.md }]}>
            <AppText color="secondary" align="center">
              {docsList.problem ?? "Zeke couldn't load your docs."}
            </AppText>
            <SmallButton
              label="Try again"
              onPress={() => {
                void actions.refresh();
              }}
            />
          </View>
        ) : loading ? (
          <ActivityIndicator
            accessibilityLabel="Loading docs"
            color={colors.secondary}
            style={{ marginTop: spacing.xl }}
          />
        ) : (
          <>
            <PrivateSection
              tree={tree}
              closed={closed}
              onToggle={toggle}
              docRow={docRow}
              onFolderActions={docActions.showFolderMenu}
            />
            <SharedSection tree={tree} closed={closed} onToggle={toggle} docRow={docRow} />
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
      <DocsSectionLabel label="Private" first />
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
      <DocsSectionLabel label="Shared" first={false} />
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
  header: {
    flexDirection: "row",
    alignItems: "center",
    height: 56,
    gap: 2,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  center: { alignItems: "center", justifyContent: "center" },
});

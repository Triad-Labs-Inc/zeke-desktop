import { isPersonalDoc, personalAccessLine } from "@zeke/shared/docPlaces";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { isListKnown, personalPath } from "../src/lib/docsListModel.ts";
import {
  itemsKept,
  type PlaceFilter,
  placeItems,
  placePills,
  sharedWithLine,
} from "../src/lib/spacesModel.ts";
import type { Doc } from "../src/lib/wire.ts";
import { MoveToFolderSheet } from "../src/screens/MoveToFolderSheet.tsx";
import { NewSheet } from "../src/screens/NewSheet.tsx";
import { DocRow, PlaceHome, PlaceRows } from "../src/screens/PlaceHome.tsx";
import { type DocPlace, useDocActions } from "../src/screens/useDocActions.ts";
import { useLeave } from "../src/screens/useLeave.ts";
import { useDocsList, useSpaces } from "../src/state/AppSessionProvider.tsx";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../src/theme/tokens.ts";
import { Ellipsis, FolderPlus, Plus } from "../src/ui/icons.ts";
import { RoundIconButton } from "../src/ui/RoundIconButton.tsx";
import { SmallButton } from "../src/ui/SmallButton.tsx";
import { useMinuteClock } from "../src/ui/useMinuteClock.ts";

const place: DocPlace = { kind: "personal" };

/**
 * Personal: the person's own docs outside any Space, with their folders,
 * in the order they arranged, or one of those folders (`?folder=`). It
 * opens as a Space does, but nobody can be added to it, so it has no people
 * button and nothing to rename or delete. Under each doc is whom it is
 * shared with.
 */
export default function Personal() {
  const { folder: folderId } = useLocalSearchParams<{ folder?: string }>();
  const { colors } = useTheme();
  const router = useRouter();
  const leave = useLeave();
  const { docsList, actions } = useDocsList();
  const { spaces } = useSpaces();
  const docActions = useDocActions();
  const now = useMinuteClock();
  const [chosen, setChosen] = useState<PlaceFilter>("all");
  const [newOpen, setNewOpen] = useState(false);

  // A doc screen closing may have sent, or kept, edits: the quiet dots follow.
  useFocusEffect(
    useCallback(() => {
      void actions.refreshUnsent();
    }, [actions]),
  );

  const docs = useMemo(() => docsList.docs.filter(isPersonalDoc), [docsList.docs]);
  const items = useMemo(() => placeItems(docs, docsList.folders), [docs, docsList.folders]);
  const unsent = useMemo(() => new Set(docsList.unsentDocIds), [docsList.unsentDocIds]);

  const known = isListKnown(docsList);
  const opened = items.find((item) => item.kind === "folder" && item.folder.id === folderId);
  const folder = opened?.kind === "folder" ? opened : null;
  const inFolder = folderId !== undefined;
  const pills = inFolder ? [] : placePills(docs, "personal", known);
  // A pill that went with its last doc keeps nothing hidden.
  const filter = pills.some((pill) => pill.filter === chosen) ? chosen : "all";
  const rows = inFolder
    ? (folder?.docs ?? []).map((doc) => ({ kind: "doc" as const, doc }))
    : itemsKept(items, filter);

  const newDocButton = (
    <SmallButton
      label="New doc"
      busy={docActions.creating}
      onPress={() => void docActions.newDoc(folder?.folder.id ?? null)}
    />
  );
  const empty = inFolder
    ? folder === null
      ? { words: "This folder isn't there any more." }
      : { words: "No docs in this folder yet.", action: newDocButton }
    : filter === "all"
      ? {
          words: "Nothing here yet. Only you can open what you write here, until you share it.",
          action: newDocButton,
        }
      : {
          words:
            filter === "shared"
              ? "You haven't shared any of these docs."
              : "Nothing of this kind yet.",
        };

  const renderDoc = (doc: Doc) => (
    <DocRow
      key={doc.id}
      doc={doc}
      note={sharedWithLine(doc)}
      now={now}
      unsent={unsent}
      hereNow={spaces.hereNow}
      actions={docActions}
    />
  );

  return (
    <>
      <PlaceHome
        title={inFolder ? (folder?.folder.name ?? "Folder") : "Personal"}
        description={inFolder ? null : "For drafts, notes and anything not ready to share."}
        access={inFolder ? "Folder in Personal" : known ? personalAccessLine(docs) : null}
        buttons={
          inFolder && folder === null ? null : (
            <>
              {folder === null ? null : (
                <RoundIconButton
                  accessibilityLabel="Folder options"
                  onPress={() => docActions.showFolderMenu(place, folder.folder, leave)}
                >
                  <Ellipsis size={18} color={colors.onSurface} strokeWidth={iconStroke.strong} />
                </RoundIconButton>
              )}
              <RoundIconButton
                filled
                accessibilityLabel="New"
                accessibilityHint="Makes something in Personal"
                onPress={() => setNewOpen(true)}
              >
                <Plus size={18} color={colors.primaryForeground} strokeWidth={iconStroke.chevron} />
              </RoundIconButton>
            </>
          )
        }
        pills={pills.map((pill) => ({
          key: pill.filter,
          label: pill.label,
          selected: filter === pill.filter,
          onPress: () => setChosen(pill.filter),
        }))}
        problem={docActions.problem}
        onDismissProblem={docActions.dismissProblem}
        listProblem={
          docsList.problem === null
            ? null
            : { message: docsList.problem, onTryAgain: () => void actions.refresh() }
        }
        known={known}
        empty={rows.length === 0 ? empty : null}
        onRefresh={actions.refresh}
        onBack={leave}
      >
        <PlaceRows
          items={rows}
          known={known}
          now={now}
          renderDoc={renderDoc}
          onOpenFolder={({ id }) => router.push(personalPath(id))}
          onFolderMenu={(each) => docActions.showFolderMenu(place, each)}
        />
      </PlaceHome>
      <NewSheet
        visible={newOpen}
        title={folder === null ? "New in Personal" : `New in ${folder.folder.name}`}
        onNew={(kind) => void docActions.newDoc(folder?.folder.id ?? null, kind)}
        actions={
          inFolder
            ? []
            : [
                {
                  key: "folder",
                  label: "New folder",
                  Glyph: FolderPlus,
                  onPress: () => docActions.newFolder(place),
                },
              ]
        }
        onClose={() => setNewOpen(false)}
      />
      <MoveToFolderSheet {...docActions.moveSheet} />
    </>
  );
}

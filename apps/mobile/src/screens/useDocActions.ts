import { useRouter } from "expo-router";
import { type DocKind, docKindNounOf } from "@zeke/shared/docRules";
import { useState } from "react";
import { deleteDocWords, docPath, docTitleOf } from "../lib/docsListModel.ts";
import {
  deleteFolderWords,
  docActionsOf,
  type FolderPlace,
  folderPromptWords,
  type PlaceFolder,
  spaceForActions,
  spacesToMoveTo,
} from "../lib/spacesModel.ts";
import type { Doc, SpaceSummary } from "../lib/wire.ts";
import {
  useDocsList,
  useSpaces,
  useWorkspace,
  useWorkspaceRole,
} from "../state/AppSessionProvider.tsx";
import type { ActionResult } from "../state/workspaceController.ts";
import {
  askForText,
  confirmAction,
  confirmDestructive,
  type MenuItem,
  showActionMenu,
} from "../ui/actionMenu.ts";

/** Where a folder or a new doc goes: Personal, or a Space. */
export type DocPlace =
  { readonly kind: "personal" } | { readonly kind: "space"; readonly id: string };

const personal: DocPlace = { kind: "personal" };

/**
 * What the lists do with a doc or a folder, in Personal and in Spaces:
 * open a doc, make one (opened at once) or a folder, and each row's
 * actions, each offered only to who may. A failed action leaves one calm
 * sentence in `problem`.
 */
export const useDocActions = () => {
  const router = useRouter();
  const { docsList, actions } = useDocsList();
  const { spaces, actions: spaceActions } = useSpaces();
  const { workspace } = useWorkspace();
  const role = useWorkspaceRole();
  const [problem, setProblem] = useState<string | null>(null);
  /** The doc Move to folder is open for, or `null`. */
  const [moving, setMoving] = useState<Doc | null>(null);

  const report = async <A>(result: Promise<ActionResult<A>>): Promise<A | null> => {
    const done = await result;
    setProblem(done.ok ? null : done.problem);
    return done.ok ? done.value : null;
  };

  const spaceOf = (spaceId: string | null) =>
    spaces.spaces.find(({ id }) => id === spaceId) ?? null;

  /** A place as a folder's words name it. */
  const folderPlaceOf = (place: DocPlace): FolderPlace =>
    place.kind === "personal"
      ? place
      : { kind: "space", name: spaceOf(place.id)?.name ?? "this Space" };

  const openDoc = (docId: string) => router.push(docPath(docId));

  /** A new document of any kind in `place`, in its folder `folderId` when given; it opens at once. */
  const newDoc = async (
    folderId: string | null = null,
    kind: DocKind = "doc",
    place: DocPlace = personal,
  ) => {
    const doc = await report(
      place.kind === "personal"
        ? actions.createDoc({ folderId, kind })
        : spaceActions.createSpaceDoc(place.id, kind, folderId),
    );
    if (doc !== null) {
      openDoc(doc.id);
    }
  };

  /** Moves a doc into another Space, asking first when that changes who can open it. */
  const moveToSpace = async (doc: Doc, target: SpaceSummary) => {
    const asked = await spaceActions.questionOfMove(doc, target.id);
    if (!asked.ok) {
      setProblem(asked.problem);
      return;
    }
    const move = () => void report(spaceActions.moveDocToSpace(doc.id, target.id));
    if (asked.value === null) {
      move();
    } else {
      confirmAction({ ...asked.value, confirmLabel: "Move", onConfirm: move });
    }
  };

  /** Asks for a folder's name and makes it in `place`; `then` gets the new folder. */
  const newFolder = (place: DocPlace, then?: (folder: PlaceFolder) => void) => {
    askForText({
      title: "New folder",
      message: folderPromptWords(folderPlaceOf(place), "new"),
      submitLabel: "Create",
      onSubmit: (name) => {
        void report<PlaceFolder>(
          place.kind === "personal"
            ? actions.createFolder(name)
            : spaceActions.createFolder(place.id, name),
        ).then((folder) => {
          if (folder !== null) {
            then?.(folder);
          }
        });
      },
    });
  };

  const renameDoc = (doc: Doc) => {
    askForText({
      title: `Rename ${docKindNounOf(doc.kind)}`,
      value: doc.title,
      submitLabel: "Rename",
      onSubmit: (title) => {
        void report(actions.renameDoc(doc.id, title));
      },
    });
  };

  const deleteDoc = (doc: Doc) => {
    const words = deleteDocWords(doc);
    confirmDestructive({
      ...words,
      confirmLabel: `Delete ${docKindNounOf(doc.kind)}`,
      onConfirm: () => {
        void actions.deleteDoc(doc.id).then((deleted) => {
          setProblem(deleted.ok ? null : deleted.problem);
          if (deleted.ok && doc.spaceId !== null) {
            // Its Space's own list would still have it.
            void spaceActions.refreshHome(doc.spaceId);
          }
        });
      },
    });
  };

  /** A doc's actions: Rename, Move to folder, Move to Space, Delete, each only for who may. */
  const menuOf = (doc: Doc): ReadonlyArray<MenuItem> => {
    const allowed = docActionsOf(
      doc,
      { id: workspace.accountId ?? "", role },
      spaceForActions(doc, spaces.spaces, (id) => spaces.homes[id]?.details ?? null),
    );
    const targets = spacesToMoveTo(doc, spaces.spaces);
    return [
      ...(allowed.canRename ? [{ label: "Rename", onPress: () => renameDoc(doc) }] : []),
      ...(allowed.canMoveToFolder
        ? [{ label: "Move to folder", onPress: () => setMoving(doc) }]
        : []),
      ...(targets.length > 0
        ? [
            {
              label: "Move to Space",
              onPress: () =>
                showActionMenu(
                  "Move to Space",
                  targets.map((space) => ({
                    label: space.name,
                    onPress: () => void moveToSpace(doc, space),
                  })),
                ),
            },
          ]
        : []),
      ...(allowed.canDelete
        ? [{ label: "Delete", destructive: true, onPress: () => deleteDoc(doc) }]
        : []),
    ];
  };

  /** What pressing and holding a doc's row does; `undefined` when it has no action. */
  const docMenu = (doc: Doc): (() => void) | undefined => {
    const items = menuOf(doc);
    return items.length === 0 ? undefined : () => showActionMenu(docTitleOf(doc.title), items);
  };

  const renameFolder = (place: DocPlace, folder: PlaceFolder) =>
    askForText({
      title: "Rename folder",
      message: folderPromptWords(folderPlaceOf(place), "rename"),
      value: folder.name,
      submitLabel: "Rename",
      onSubmit: (name) => {
        void report<PlaceFolder>(
          place.kind === "personal"
            ? actions.renameFolder(folder.id, name)
            : spaceActions.renameFolder(place.id, folder.id, name),
        );
      },
    });

  /** A folder's actions: New doc in it, Rename, Delete (its docs stay); `onDeleted` once it is gone. */
  const showFolderMenu = (place: DocPlace, folder: PlaceFolder, onDeleted?: () => void) => {
    showActionMenu(folder.name, [
      { label: "New doc in folder", onPress: () => void newDoc(folder.id, "doc", place) },
      { label: "Rename", onPress: () => renameFolder(place, folder) },
      {
        label: "Delete folder",
        destructive: true,
        onPress: () =>
          confirmDestructive({
            ...deleteFolderWords(folder, folderPlaceOf(place)),
            confirmLabel: "Delete folder",
            onConfirm: () => {
              const deleting =
                place.kind === "personal"
                  ? actions.deleteFolder(folder.id)
                  : spaceActions.deleteFolder(place.id, folder.id);
              void deleting.then((deleted) => {
                setProblem(deleted.ok ? null : deleted.problem);
                if (deleted.ok) {
                  onDeleted?.();
                }
              });
            },
          }),
      },
    ]);
  };

  /** Puts a doc in a folder of its place, or out of any; the sheet closes at once. */
  const moveToFolder = (doc: Doc, folderId: string | null) => {
    setMoving(null);
    void report<Doc>(
      doc.spaceId === null
        ? actions.moveDoc(doc.id, folderId)
        : spaceActions.moveDocToFolder(doc.spaceId, doc.id, folderId),
    );
  };

  return {
    creating: docsList.creating,
    problem,
    dismissProblem: () => setProblem(null),
    openDoc,
    newDoc,
    newFolder,
    docMenu,
    showFolderMenu,
    /** What `MoveToFolderSheet` takes: the folders are those of the doc's own place. */
    moveSheet: {
      doc: moving,
      folders:
        moving === null || moving.spaceId === null
          ? docsList.folders
          : (spaceOf(moving.spaceId)?.folders ?? []),
      onMove: moveToFolder,
      onNewFolder: (doc: Doc) =>
        newFolder(doc.spaceId === null ? personal : { kind: "space", id: doc.spaceId }, (folder) =>
          moveToFolder(doc, folder.id),
        ),
      onClose: () => setMoving(null),
    },
  };
};

export type DocActions = ReturnType<typeof useDocActions>;

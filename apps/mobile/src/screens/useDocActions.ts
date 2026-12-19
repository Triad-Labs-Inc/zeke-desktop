import { useRouter } from "expo-router";
import type { DocKind } from "@zeke/shared/docRules";
import { useState } from "react";
import {
  deleteDocWords,
  deleteFolderWords,
  docActionsOf,
  docPath,
  docTitleOf,
  sortedSpaces,
} from "../lib/docsListModel.ts";
import type { Doc, DocFolder } from "../lib/wire.ts";
import { useDocsList, useSpaces, useWorkspaceRole } from "../state/AppSessionProvider.tsx";
import type { ActionResult } from "../state/workspaceController.ts";
import { askForText, confirmDestructive, showActionMenu } from "../ui/actionMenu.ts";

/**
 * What a Docs list does with a doc or a folder (boards M7, M8, M9): open
 * a doc, make one (opened at once) or a folder, and each row's actions,
 * each offered only to who may. A failed action leaves one calm sentence
 * in `problem`.
 */
export const useDocActions = () => {
  const router = useRouter();
  const { docsList, actions } = useDocsList();
  const { spaces, actions: spaceActions } = useSpaces();
  const role = useWorkspaceRole();
  const [problem, setProblem] = useState<string | null>(null);
  /** The doc Move to folder is open for, or `null`. */
  const [moving, setMoving] = useState<Doc | null>(null);

  const report = async <A>(result: Promise<ActionResult<A>>): Promise<A | null> => {
    const done = await result;
    setProblem(done.ok ? null : done.problem);
    return done.ok ? done.value : null;
  };

  const openDoc = (docId: string) => router.push(docPath(docId));

  /** A new Private doc, deck or workbook, in `folderId` when given; it opens at once. */
  const newDoc = async (folderId: string | null = null, kind: DocKind = "doc") => {
    const doc = await report(actions.createDoc({ folderId, kind }));
    if (doc !== null) {
      openDoc(doc.id);
    }
  };

  /** A new doc, deck or workbook in a Space (editors); it opens at once. */
  const newSpaceDoc = async (spaceId: string, kind: DocKind) => {
    const doc = await report(spaceActions.createSpaceDoc(spaceId, kind));
    if (doc !== null) {
      openDoc(doc.id);
    }
  };

  /** The Spaces a doc of the person's own may move into: those they can edit, by name. */
  const moveTargetSpaces = (doc: Doc) =>
    doc.isOwner
      ? sortedSpaces(spaces.spaces).filter(
          (space) => space.role === "edit" && space.id !== doc.spaceId,
        )
      : [];

  const moveToSpace = (doc: Doc) => {
    showActionMenu(
      "Move to space",
      moveTargetSpaces(doc).map((space) => ({
        label: space.name,
        onPress: () => {
          void report(spaceActions.moveDocToSpace(doc.id, space.id));
        },
      })),
    );
  };

  /** Asks for a folder's name and makes it; `then` gets the new folder. */
  const newFolder = (then?: (folder: DocFolder) => void) => {
    askForText({
      title: "New folder",
      message: "Folders keep your Private docs together. Only you see them.",
      submitLabel: "Create",
      onSubmit: (name) => {
        void report(actions.createFolder(name)).then((folder) => {
          if (folder !== null) {
            then?.(folder);
          }
        });
      },
    });
  };

  const renameDoc = (doc: Doc) => {
    askForText({
      title:
        doc.kind === "slides"
          ? "Rename deck"
          : doc.kind === "sheets"
            ? "Rename sheet"
            : "Rename doc",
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
      confirmLabel:
        doc.kind === "slides"
          ? "Delete deck"
          : doc.kind === "sheets"
            ? "Delete sheet"
            : "Delete doc",
      onConfirm: () => {
        void report(actions.deleteDoc(doc.id));
      },
    });
  };

  /** The + of the Docs header (M7): New doc, New folder. */
  const showNewMenu = () => {
    showActionMenu("New", [
      { label: "New doc", onPress: () => void newDoc(null) },
      { label: "New folder", onPress: () => newFolder() },
    ]);
  };

  /** A doc's actions (M9): Rename, Move to folder, Delete, each only for who may. */
  const showDocMenu = (doc: Doc) => {
    const allowed = docActionsOf(doc, role);
    showActionMenu(docTitleOf(doc.title), [
      ...(allowed.canRename ? [{ label: "Rename", onPress: () => renameDoc(doc) }] : []),
      ...(allowed.canMove ? [{ label: "Move to folder", onPress: () => setMoving(doc) }] : []),
      ...(moveTargetSpaces(doc).length > 0
        ? [{ label: "Move to space", onPress: () => moveToSpace(doc) }]
        : []),
      ...(allowed.canDelete
        ? [{ label: "Delete", destructive: true, onPress: () => deleteDoc(doc) }]
        : []),
    ]);
  };

  /** A folder's actions (M8): New doc in it, Rename, Delete (its docs stay). */
  const showFolderMenu = (folder: DocFolder) => {
    showActionMenu(folder.name, [
      { label: "New doc in folder", onPress: () => void newDoc(folder.id) },
      {
        label: "Rename",
        onPress: () =>
          askForText({
            title: "Rename folder",
            message: "Only you see your folders.",
            value: folder.name,
            submitLabel: "Rename",
            onSubmit: (name) => {
              void report(actions.renameFolder(folder.id, name));
            },
          }),
      },
      {
        label: "Delete folder",
        destructive: true,
        onPress: () =>
          confirmDestructive({
            ...deleteFolderWords(folder),
            confirmLabel: "Delete folder",
            onConfirm: () => {
              void report(actions.deleteFolder(folder.id));
            },
          }),
      },
    ]);
  };

  /** Moves the doc Move to folder is open for; the sheet closes at once. */
  const moveTo = (doc: Doc, folderId: string | null) => {
    setMoving(null);
    if (doc.folderId !== folderId) {
      void report(actions.moveDoc(doc.id, folderId));
    }
  };

  return {
    creating: docsList.creating,
    problem,
    dismissProblem: () => setProblem(null),
    openDoc,
    newDoc,
    newSpaceDoc,
    newFolder,
    showNewMenu,
    showDocMenu,
    showFolderMenu,
    moving,
    closeMove: () => setMoving(null),
    moveTo,
  };
};

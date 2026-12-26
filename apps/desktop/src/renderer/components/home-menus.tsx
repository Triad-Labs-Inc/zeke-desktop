import type { WorkspaceRole } from "@zeke/shared";
import { type ReactNode, useState } from "react";
import type { CreatableDocKind } from "../../desktopDocKinds.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { DocDialogs, type DocDialogRequest } from "./doc-dialogs.tsx";
import { DocMenuItems, FolderMenu, hasDocActions, RowMenu } from "./docs-sidebar-rows.tsx";
import type { HomeMenus } from "./documents-home.tsx";

/** A new document in a folder of Personal, or of a Space; the sidebar's notice says why not. */
export async function createInFolder(
  docs: DocsController,
  folderId: string,
  kind: CreatableDocKind,
  spaceId?: string,
): Promise<void> {
  if (spaceId === undefined) {
    await docs.createDoc(folderId, kind);
    return;
  }
  const error = await docs.createSpaceDoc(spaceId, kind, folderId);
  if (error !== null) docs.showNotice(error);
}

/**
 * The ⋯ of a home's rows, the sidebar's own menus: a doc's and a folder's
 * (Personal's, or `space`'s for its editors). `dialogs` goes on the page,
 * and `newFolder` opens the first of them, for New.
 */
export function useHomeMenus({
  docs,
  workspaceRole,
  space,
  arrangeable,
}: {
  docs: DocsController;
  workspaceRole: WorkspaceRole;
  /** The Space whose home it is; Personal without one. */
  space?: { readonly id: string; readonly name: string; readonly canEdit: boolean };
  /** Whether the list is in the order people arrange: Move up and Move down show in it. */
  arrangeable: boolean;
}): { readonly menus: HomeMenus; readonly dialogs: ReactNode; readonly newFolder: () => void } {
  const [dialog, setDialog] = useState<DocDialogRequest | null>(null);
  const inSpace = space === undefined ? {} : { space: { id: space.id, name: space.name } };
  return {
    newFolder: () => setDialog({ kind: "new-folder", ...inSpace }),
    dialogs: <DocDialogs request={dialog} docs={docs} onClose={() => setDialog(null)} />,
    menus: {
      doc: (doc) =>
        hasDocActions(doc, workspaceRole, docs) ? (
          <RowMenu label={`Options for ${docTitleOf(doc.title)}`} align="end">
            {(then) => (
              <DocMenuItems
                doc={doc}
                arrangeable={arrangeable}
                workspaceRole={workspaceRole}
                docs={docs}
                then={then}
                ask={setDialog}
                onRename={() => setDialog({ kind: "rename-doc", docId: doc.id, title: doc.title })}
              />
            )}
          </RowMenu>
        ) : null,
      folder: (folder) =>
        space?.canEdit === false ? null : (
          <FolderMenu
            folder={folder}
            {...inSpace}
            align="end"
            ask={setDialog}
            onCreate={(kind) => void createInFolder(docs, folder.id, kind, space?.id)}
            onChooseFiles={() =>
              void docs.added.choose(
                space === undefined
                  ? { kind: "personal", folderId: folder.id }
                  : { kind: "space", spaceId: space.id, folderId: folder.id },
              )
            }
          />
        ),
    },
  };
}

import type { DocRole, SpacesViewEncoded } from "@zeke/shared";
import { useCallback } from "react";
import type { DocEncoded, DocsAnswer } from "../../docsIpc.ts";
import type { NewSpace, SpaceDetailsEncoded, SpaceEdit } from "../../spacesIpc.ts";
import { hereNowOf } from "./spaces.ts";
import { useMainProcessView } from "./useMainProcessView.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/** The Spaces of one workspace, as the main process keeps them. */
export type WorkspaceSpaces = NonNullable<SpacesViewEncoded["workspace"]>;
export type SpaceSummaryEncoded = WorkspaceSpaces["spaces"][number];
export type SpaceHomeEncoded = WorkspaceSpaces["homes"][number];

/** Shown when the main process does not answer a Spaces call at all. */
const noAnswer = "Zeke could not do that. Try again.";

/**
 * What the main column shows with no doc open: the overview, one Space's
 * home, or the two pages no Space on the server is behind (`docsSidebar.ts`):
 * Personal's home and Shared with me.
 */
export type SpacesPage =
  | { readonly kind: "overview" }
  | { readonly kind: "space"; readonly spaceId: string }
  | { readonly kind: "personal" }
  | { readonly kind: "shared-with-me" };

export type SpaceCreateAnswer =
  | { readonly ok: true; readonly space: SpaceDetailsEncoded }
  | { readonly ok: false; readonly error: string };

export interface SpacesController {
  /** The Spaces of the workspace on screen; `undefined` until the main process has them. */
  readonly workspace: WorkspaceSpaces | undefined;
  /** The Space's home as main holds it, once opened. */
  readonly homeOf: (spaceId: string) => SpaceHomeEncoded | undefined;
  /** The Space as the list has it, or `undefined` when the list does not (or `spaceId` is `null`). */
  readonly summaryOf: (spaceId: string | null) => SpaceSummaryEncoded | undefined;
  /** How many people have the Space doc open now ("here now"); `0` for none, or no Space. */
  readonly hereNowOf: (doc: Pick<DocEncoded, "id" | "spaceId">) => number;
  /** Asks main to show the Space's home (cache first) and read it again. */
  readonly openHome: (spaceId: string) => void;
  /** A new Space with its first members, all or nothing; the window opens it on success. */
  readonly createSpace: (request: NewSpace) => Promise<SpaceCreateAnswer>;
  /** Reads the Spaces and the homes opened again (Try again). */
  readonly reload: () => void;
  /** Renames or describes a Space: `null` once done, else the sentence that says why not. */
  readonly updateSpace: (spaceId: string, edit: SpaceEdit) => Promise<string | null>;
  /** Deletes a Space; its documents go back to their owners. */
  readonly deleteSpace: (spaceId: string) => Promise<string | null>;
  /** A new folder in a Space, for everyone in it (its editors, as each folder call). */
  readonly createFolder: (spaceId: string, name: string) => Promise<string | null>;
  readonly renameFolder: (
    spaceId: string,
    folderId: string,
    name: string,
  ) => Promise<string | null>;
  /** Deletes a folder; its documents move to the Space's top. */
  readonly deleteFolder: (spaceId: string, folderId: string) => Promise<string | null>;
  /** Adds a member with a role, or changes a member's role. */
  readonly setMember: (spaceId: string, userId: string, role: DocRole) => Promise<string | null>;
  readonly removeMember: (spaceId: string, userId: string) => Promise<string | null>;
  /** Leaves a Space; refused for its last editor. */
  readonly leave: (spaceId: string) => Promise<string | null>;
}

const getSpaces = () => window.zeke.spaces();
const onSpacesChanged = (listener: (view: SpacesViewEncoded) => void) =>
  window.zeke.onSpacesChanged(listener);

/** The view's Spaces only when they are about `entry`, the workspace on screen. */
function spacesOf(
  view: SpacesViewEncoded | undefined,
  entry: AccountWorkspace | undefined,
): WorkspaceSpaces | undefined {
  const shown = view?.workspace ?? undefined;
  return shown !== undefined &&
    entry !== undefined &&
    shown.accountId === entry.accountId &&
    shown.workspaceId === entry.workspace.id
    ? shown
    : undefined;
}

/**
 * The workspace's Spaces and the homes opened (see `useMainProcessView`;
 * the main process loads them for the selected workspace by itself and
 * keeps them live), and the actions of browsing and creating them. Each
 * action answers a calm sentence when it fails; the main process pushes
 * the changed lists itself. A Space's documents are the docs list's
 * (`useDocs`).
 */
export function useSpaces(entry: AccountWorkspace | undefined): SpacesController {
  const { view } = useMainProcessView("Spaces", getSpaces, onSpacesChanged);
  const workspace = spacesOf(view, entry);
  const accountId = entry?.accountId;
  const workspaceId = entry?.workspace.id;
  // Stable per workspace: a page opens a home from an effect.
  const openHome = useCallback(
    (spaceId: string) => {
      if (accountId !== undefined && workspaceId !== undefined) {
        window.zeke
          .openSpaceHome(accountId, workspaceId, spaceId)
          .catch((error: unknown) => console.error("Could not open a Space", error));
      }
    },
    [accountId, workspaceId],
  );

  /** One Space action for the workspace on screen: `null` once done, else why not. */
  const act = async (
    what: string,
    call: (account: string, workspace: string) => Promise<DocsAnswer<unknown>>,
  ): Promise<string | null> => {
    if (entry === undefined) {
      return noAnswer;
    }
    try {
      const answer = await call(entry.accountId, entry.workspace.id);
      return answer.status === "done" ? null : answer.message;
    } catch (cause) {
      console.error(`${what} failed`, cause);
      return noAnswer;
    }
  };

  return {
    workspace,
    homeOf: (spaceId) => workspace?.homes.find((home) => home.spaceId === spaceId),
    summaryOf: (spaceId) =>
      spaceId === null ? undefined : workspace?.spaces.find((space) => space.id === spaceId),
    hereNowOf: (doc) => hereNowOf(workspace, doc),
    openHome,
    createSpace: async (request) => {
      if (entry === undefined) {
        return { ok: false, error: noAnswer };
      }
      try {
        const answer = await window.zeke.createSpace(entry.accountId, entry.workspace.id, request);
        return answer.status === "done"
          ? { ok: true, space: answer.value }
          : { ok: false, error: answer.message };
      } catch (cause) {
        console.error("Creating a Space failed", cause);
        return { ok: false, error: noAnswer };
      }
    },
    reload: () => {
      if (entry !== undefined) {
        window.zeke
          .refreshSpaces(entry.accountId, entry.workspace.id)
          .catch((error: unknown) => console.error("Could not load the Spaces again", error));
      }
    },
    updateSpace: (spaceId, edit) =>
      act("Changing a Space", (account, inWorkspace) =>
        window.zeke.updateSpace(account, inWorkspace, spaceId, edit),
      ),
    deleteSpace: (spaceId) =>
      act("Deleting a Space", (account, inWorkspace) =>
        window.zeke.deleteSpace(account, inWorkspace, spaceId),
      ),
    createFolder: (spaceId, name) =>
      act("Creating a Space folder", (account, inWorkspace) =>
        window.zeke.createSpaceFolder(account, inWorkspace, spaceId, name),
      ),
    renameFolder: (spaceId, folderId, name) =>
      act("Renaming a Space folder", (account, inWorkspace) =>
        window.zeke.renameSpaceFolder(account, inWorkspace, spaceId, folderId, name),
      ),
    deleteFolder: (spaceId, folderId) =>
      act("Deleting a Space folder", (account, inWorkspace) =>
        window.zeke.deleteSpaceFolder(account, inWorkspace, spaceId, folderId),
      ),
    setMember: (spaceId, userId, role) =>
      act("Setting a Space member", (account, inWorkspace) =>
        window.zeke.setSpaceMember(account, inWorkspace, spaceId, userId, role),
      ),
    removeMember: (spaceId, userId) =>
      act("Removing a Space member", (account, inWorkspace) =>
        window.zeke.removeSpaceMember(account, inWorkspace, spaceId, userId),
      ),
    leave: (spaceId) =>
      act("Leaving a Space", (account, inWorkspace) =>
        window.zeke.leaveSpace(account, inWorkspace, spaceId),
      ),
  };
}

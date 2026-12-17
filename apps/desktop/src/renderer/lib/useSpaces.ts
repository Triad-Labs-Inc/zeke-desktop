import type { SpacesViewEncoded } from "@zeke/shared";
import { useCallback } from "react";
import type { NewSpace, SpaceDetailsEncoded } from "../../spacesIpc.ts";
import { useMainProcessView } from "./useMainProcessView.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/** The Spaces of one workspace, as the main process keeps them. */
export type WorkspaceSpaces = NonNullable<SpacesViewEncoded["workspace"]>;
export type SpaceSummaryEncoded = WorkspaceSpaces["spaces"][number];
export type SpaceHomeEncoded = WorkspaceSpaces["homes"][number];

/** Shown when the main process does not answer a Spaces call at all. */
const noAnswer = "Zeke could not do that. Try again.";

/** What Docs shows in its main column with no doc open: the overview, or one Space's home. */
export type SpacesPage =
  { readonly kind: "overview" } | { readonly kind: "space"; readonly spaceId: string };

export type SpaceCreateAnswer =
  | { readonly ok: true; readonly space: SpaceDetailsEncoded }
  | { readonly ok: false; readonly error: string };

export interface SpacesController {
  /** The Spaces of the workspace on screen; `undefined` until the main process has them. */
  readonly workspace: WorkspaceSpaces | undefined;
  /** The Space's home as main holds it, once opened. */
  readonly homeOf: (spaceId: string) => SpaceHomeEncoded | undefined;
  /** Asks main to show the Space's home (cache first) and read it again. */
  readonly openHome: (spaceId: string) => void;
  /** A new Space with its first members, all or nothing; the window opens it on success. */
  readonly createSpace: (request: NewSpace) => Promise<SpaceCreateAnswer>;
  /** Reads the Spaces and the homes opened again (Try again). */
  readonly reload: () => void;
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

  return {
    workspace,
    homeOf: (spaceId) => workspace?.homes.find((home) => home.spaceId === spaceId),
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
  };
}

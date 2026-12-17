import type { DocRole, SpaceDetails, SpacesViewEncoded } from "@zeke/shared";
import type { DocsAnswer } from "./docsIpc.ts";

/**
 * The IPC of Spaces, apart from `ipc.ts` like `docsIpc.ts` (which `ipc.ts`
 * spreads into `IpcChannel`, and whose `ZekeApi` extends
 * {@link SpacesZekeApi}). Request and answer, except the pushed view. A
 * doc made in a Space is the docs list's (`DocsZekeApi.createSpaceDoc`).
 */
export const SpacesIpcChannel = {
  getSpaces: "spaces:get",
  refreshSpaces: "spaces:refresh",
  openSpaceHome: "spaces:open-home",
  createSpace: "spaces:create",
  /** Main to window: the selected workspace's Spaces or a Space's home changed. */
  spacesChanged: "spaces:changed",
} as const;

/** The channels the window invokes for Spaces, like `docsChannels`. */
export const spacesChannels = [
  SpacesIpcChannel.getSpaces,
  SpacesIpcChannel.refreshSpaces,
  SpacesIpcChannel.openSpaceHome,
  SpacesIpcChannel.createSpace,
] as const;

export type SpacesChannel = (typeof spacesChannels)[number];

export type SpaceDetailsEncoded = typeof SpaceDetails.Encoded;

/** A new Space as the window asks for it (board A4): everyone in `memberIds` gets `role`. */
export interface NewSpace {
  readonly name: string;
  /** `null` for none. */
  readonly description: string | null;
  readonly memberIds: ReadonlyArray<string>;
  readonly role: DocRole;
}

/** What `window.zeke` offers for Spaces. Each call names the workspace it acts on. */
export interface SpacesZekeApi {
  /** The selected workspace's Spaces and the homes opened, as main holds them. */
  spaces(): Promise<SpacesViewEncoded>;
  /** Reads the workspace's Spaces and the homes opened again (Try again). */
  refreshSpaces(accountId: string, workspaceId: string): Promise<SpacesViewEncoded>;
  /** Shows a Space's home from this computer's cache at once, then reads it from the server. */
  openSpaceHome(accountId: string, workspaceId: string, spaceId: string): Promise<void>;
  /** A new Space with its first members, made in one request: all of it, or nothing. */
  createSpace(
    accountId: string,
    workspaceId: string,
    request: NewSpace,
  ): Promise<DocsAnswer<SpaceDetailsEncoded>>;
  /** Calls `listener` with every new Spaces view; returns a function that stops it. */
  onSpacesChanged(listener: (view: SpacesViewEncoded) => void): () => void;
}

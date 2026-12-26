import type {
  DocRole,
  PlacedItem,
  SpaceDetails,
  SpaceFolder,
  SpacesViewEncoded,
} from "@zeke/shared";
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
  updateSpace: "spaces:update",
  deleteSpace: "spaces:delete",
  setSpaceMember: "spaces:set-member",
  removeSpaceMember: "spaces:remove-member",
  leaveSpace: "spaces:leave",
  arrangeSpace: "spaces:arrange",
  createSpaceFolder: "spaces:create-folder",
  renameSpaceFolder: "spaces:rename-folder",
  deleteSpaceFolder: "spaces:delete-folder",
  arrangeSpaceFolder: "spaces:arrange-folder",
  /** Main to window: the selected workspace's Spaces or a Space's home changed. */
  spacesChanged: "spaces:changed",
} as const;

/** The channels the window invokes for Spaces, like `docsChannels`. */
export const spacesChannels = [
  SpacesIpcChannel.getSpaces,
  SpacesIpcChannel.refreshSpaces,
  SpacesIpcChannel.openSpaceHome,
  SpacesIpcChannel.createSpace,
  SpacesIpcChannel.updateSpace,
  SpacesIpcChannel.deleteSpace,
  SpacesIpcChannel.setSpaceMember,
  SpacesIpcChannel.removeSpaceMember,
  SpacesIpcChannel.leaveSpace,
  SpacesIpcChannel.arrangeSpace,
  SpacesIpcChannel.createSpaceFolder,
  SpacesIpcChannel.renameSpaceFolder,
  SpacesIpcChannel.deleteSpaceFolder,
  SpacesIpcChannel.arrangeSpaceFolder,
] as const;

export type SpacesChannel = (typeof spacesChannels)[number];

export type SpaceDetailsEncoded = typeof SpaceDetails.Encoded;
export type SpaceFolderEncoded = typeof SpaceFolder.Encoded;

/** A new Space as the window asks for it (board A4): everyone in `memberIds` gets `role`. */
export interface NewSpace {
  readonly name: string;
  /** `null` for none. */
  readonly description: string | null;
  readonly memberIds: ReadonlyArray<string>;
  readonly role: DocRole;
}

/** A Space renamed or described: a field left out stays; a `null` or blank description clears it. */
export interface SpaceEdit {
  readonly name?: string;
  readonly description?: string | null;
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
  /** Renames or describes a Space (its editors). */
  updateSpace(
    accountId: string,
    workspaceId: string,
    spaceId: string,
    edit: SpaceEdit,
  ): Promise<DocsAnswer<SpaceDetailsEncoded>>;
  /** Deletes a Space; its documents go back to their owners' Private docs. */
  deleteSpace(accountId: string, workspaceId: string, spaceId: string): Promise<DocsAnswer<null>>;
  /** Adds a member with a role, or changes a member's role. */
  setSpaceMember(
    accountId: string,
    workspaceId: string,
    spaceId: string,
    userId: string,
    role: DocRole,
  ): Promise<DocsAnswer<SpaceDetailsEncoded>>;
  /** Removes another member. */
  removeSpaceMember(
    accountId: string,
    workspaceId: string,
    spaceId: string,
    userId: string,
  ): Promise<DocsAnswer<SpaceDetailsEncoded>>;
  /** Leaves a Space; refused for its last editor. */
  leaveSpace(accountId: string, workspaceId: string, spaceId: string): Promise<DocsAnswer<null>>;
  /** Puts the Space right after another in the person's own list, or on top with `null`. */
  arrangeSpace(
    accountId: string,
    workspaceId: string,
    spaceId: string,
    after: string | null,
  ): Promise<DocsAnswer<null>>;
  /** A new folder in the Space, shared by everyone in it (its editors, as each call below). */
  createSpaceFolder(
    accountId: string,
    workspaceId: string,
    spaceId: string,
    name: string,
  ): Promise<DocsAnswer<SpaceFolderEncoded>>;
  renameSpaceFolder(
    accountId: string,
    workspaceId: string,
    spaceId: string,
    folderId: string,
    name: string,
  ): Promise<DocsAnswer<SpaceFolderEncoded>>;
  /** Deletes the folder; its documents move to the Space's top. */
  deleteSpaceFolder(
    accountId: string,
    workspaceId: string,
    spaceId: string,
    folderId: string,
  ): Promise<DocsAnswer<null>>;
  /** Puts the folder right after another item at the Space's top, or on top with `null`. */
  arrangeSpaceFolder(
    accountId: string,
    workspaceId: string,
    spaceId: string,
    folderId: string,
    after: PlacedItem | null,
  ): Promise<DocsAnswer<SpaceFolderEncoded>>;
  /** Calls `listener` with every new Spaces view; returns a function that stops it. */
  onSpacesChanged(listener: (view: SpacesViewEncoded) => void): () => void;
}

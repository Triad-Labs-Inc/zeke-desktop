import type {
  Doc,
  DocAgentRunDetail,
  DocAgentRunList,
  DocComment,
  DocImageUploaded,
  DocLinkPreview,
  DocLinkPreviewResolved,
  DocCommentList,
  DocCommentReply,
  DocCommentRequestAnchor,
  DocDetails,
  DocFolder,
  DocRole,
  DocShareTarget,
  DocsViewEncoded,
  DocVersionDetail,
  DocVersionList,
  ExpectedDocPlace,
  PlacedItem,
  WorkspacePublicDocLinks,
} from "@zeke/shared";
import type { DocSessionState, DocSessionStatus } from "@zeke/doc-sync";
import type { CreatableDocKind } from "./desktopDocKinds.ts";
import type {
  DocCellsCursor,
  DocLocalPlace,
  DocPresencePerson,
  DocRemoteCursor,
} from "@zeke/shared/docSyncProtocol";

export type {
  DocCellsCursor,
  DocLocalPlace,
  DocPresencePerson,
  DocRemoteCursor,
  DocSessionState,
  DocSessionStatus,
};

/**
 * The IPC of docs, apart from `ipc.ts` (which spreads these names into
 * `IpcChannel` and whose `ZekeApi` extends {@link DocsZekeApi}), so that
 * file stays small.
 *
 * The list and its actions are request and answer (`ipcRenderer.invoke`).
 * A doc's text never crosses as JSON: Yjs updates cross as raw
 * `Uint8Array`s (structured clone), the window's own edits one way
 * (`sendDocUpdate`, `ipcRenderer.send`, never waiting on main), and the
 * room's edits and the open doc's state the other (`onDocSessionEvent`).
 * Presence travels the same way: the window's cursor one way
 * (`sendDocCursor`), who is here and the others' cursors the other.
 */
export const DocsIpcChannel = {
  getDocs: "docs:get",
  refreshDocs: "docs:refresh",
  createDoc: "docs:create",
  createSpaceDoc: "docs:create-space-doc",
  renameDoc: "docs:rename",
  moveDoc: "docs:move",
  setDocSpaceFolder: "docs:set-space-folder",
  arrangeDoc: "docs:arrange",
  deleteDoc: "docs:delete",
  createDocFolder: "docs:create-folder",
  renameDocFolder: "docs:rename-folder",
  arrangeDocFolder: "docs:arrange-folder",
  deleteDocFolder: "docs:delete-folder",
  getDocDetails: "docs:details",
  shareDoc: "docs:share",
  unshareDoc: "docs:unshare",
  makeDocPrivate: "docs:make-private",
  moveDocToSpace: "docs:move-to-space",
  setDocPublicLink: "docs:public-link",
  searchDocShareSlackPeople: "docs:share-slack-people",
  openDoc: "docs:open",
  closeDoc: "docs:close",
  saveUnsentDocCopy: "docs:save-unsent-copy",
  discardUnsentDocUpdates: "docs:discard-unsent",
  listDocComments: "docs:comments",
  createDocComment: "docs:create-comment",
  replyToDocComment: "docs:reply-to-comment",
  setDocCommentResolved: "docs:resolve-comment",
  listDocAgentRuns: "docs:agent-runs",
  getDocAgentRun: "docs:agent-run",
  undoDocAgentRun: "docs:undo-agent-run",
  listDocVersions: "docs:versions",
  getDocVersion: "docs:version",
  copyDocVersion: "docs:copy-version",
  listWorkspacePublicDocLinks: "docs:workspace-public-links",
  setWorkspacePublicDocLinks: "docs:set-workspace-public-links",
  revokeWorkspacePublicDocLink: "docs:revoke-workspace-public-link",
  uploadDocImage: "docs:upload-image",
  pickDocImages: "docs:pick-images",
  saveDocImage: "docs:save-image",
  listDocLinkPreviews: "docs:link-previews",
  resolveDocLinkPreview: "docs:resolve-link-preview",
  /** Window to main, without an answer (`ipcMain.on`): one Yjs update the person made. */
  sendDocUpdate: "docs:send-update",
  /** Window to main, without an answer (`ipcMain.on`): the person's cursor, for the others. */
  sendDocCursor: "docs:send-cursor",
  /** Main to window: the selected workspace's docs changed. */
  docsChanged: "docs:changed",
  /** Main to window: a doc's comments changed ({@link DocCommentsChangedEvent}). */
  docCommentsChanged: "docs:comments-changed",
  /** Main to window: what agents changed in a doc is another now ({@link DocAgentRunsChangedEvent}). */
  docAgentRunsChanged: "docs:agent-runs-changed",
  /** Main to window: the open doc's snapshot, a room's update, or its state. */
  docSessionEvent: "docs:session-event",
} as const;

/** The channels the window invokes for docs, like `inboxChannels`. */
export const docsChannels = [
  DocsIpcChannel.getDocs,
  DocsIpcChannel.refreshDocs,
  DocsIpcChannel.createDoc,
  DocsIpcChannel.createSpaceDoc,
  DocsIpcChannel.renameDoc,
  DocsIpcChannel.moveDoc,
  DocsIpcChannel.setDocSpaceFolder,
  DocsIpcChannel.arrangeDoc,
  DocsIpcChannel.deleteDoc,
  DocsIpcChannel.createDocFolder,
  DocsIpcChannel.renameDocFolder,
  DocsIpcChannel.arrangeDocFolder,
  DocsIpcChannel.deleteDocFolder,
  DocsIpcChannel.getDocDetails,
  DocsIpcChannel.shareDoc,
  DocsIpcChannel.unshareDoc,
  DocsIpcChannel.makeDocPrivate,
  DocsIpcChannel.moveDocToSpace,
  DocsIpcChannel.setDocPublicLink,
  DocsIpcChannel.searchDocShareSlackPeople,
  DocsIpcChannel.openDoc,
  DocsIpcChannel.closeDoc,
  DocsIpcChannel.saveUnsentDocCopy,
  DocsIpcChannel.discardUnsentDocUpdates,
  DocsIpcChannel.listDocComments,
  DocsIpcChannel.createDocComment,
  DocsIpcChannel.replyToDocComment,
  DocsIpcChannel.setDocCommentResolved,
  DocsIpcChannel.listDocAgentRuns,
  DocsIpcChannel.getDocAgentRun,
  DocsIpcChannel.undoDocAgentRun,
  DocsIpcChannel.listDocVersions,
  DocsIpcChannel.getDocVersion,
  DocsIpcChannel.copyDocVersion,
  DocsIpcChannel.listWorkspacePublicDocLinks,
  DocsIpcChannel.setWorkspacePublicDocLinks,
  DocsIpcChannel.revokeWorkspacePublicDocLink,
] as const;

export type DocsChannel = (typeof docsChannels)[number];

/** The channels the window invokes for a doc's images and link previews (`main/docs/docMediaIpc.ts`). */
export const docMediaChannels = [
  DocsIpcChannel.uploadDocImage,
  DocsIpcChannel.pickDocImages,
  DocsIpcChannel.saveDocImage,
  DocsIpcChannel.listDocLinkPreviews,
  DocsIpcChannel.resolveDocLinkPreview,
] as const;

export type DocMediaChannel = (typeof docMediaChannels)[number];

export type DocEncoded = typeof Doc.Encoded;
export type DocFolderEncoded = typeof DocFolder.Encoded;
export type DocDetailsEncoded = typeof DocDetails.Encoded;
export type DocCommentEncoded = typeof DocComment.Encoded;
export type DocCommentListEncoded = typeof DocCommentList.Encoded;
export type DocCommentReplyEncoded = typeof DocCommentReply.Encoded;
export type DocAgentRunListEncoded = typeof DocAgentRunList.Encoded;
export type DocAgentRunDetailEncoded = typeof DocAgentRunDetail.Encoded;
export type DocVersionListEncoded = typeof DocVersionList.Encoded;
export type DocVersionDetailEncoded = typeof DocVersionDetail.Encoded;
export type WorkspacePublicDocLinksEncoded = typeof WorkspacePublicDocLinks.Encoded;
export type DocImageUploadedEncoded = typeof DocImageUploaded.Encoded;
export type DocLinkPreviewEncoded = typeof DocLinkPreview.Encoded;
export type DocLinkPreviewResolvedEncoded = typeof DocLinkPreviewResolved.Encoded;

/**
 * A new comment, as the window sends it: the room marks `anchor`'s text
 * (on a deck: keeps where it stands on a slide), or it stands on the
 * block `targetBlockId` (an image) as a whole; never both.
 */
export interface NewDocCommentInput {
  readonly body: string;
  /** The commented text as it reads now (an image's caption, for a block). */
  readonly quote: string;
  /**
   * A prose doc's text (base64 Yjs relative positions), or a deck's place
   * (`kind: "slide"`); `null` for a comment on a block or the whole doc.
   */
  readonly anchor: typeof DocCommentRequestAnchor.Encoded | null;
  /** The block the comment stands on (an image); `null` or left out for text or the doc. */
  readonly targetBlockId?: string | null;
  readonly mentionedUserIds: ReadonlyArray<string>;
}

/** An image picked from disk, as main hands it over: its bytes and its file's name. */
/** A single image file picked from disk, ready to upload. */
export interface PickedDocImage {
  readonly bytes: Uint8Array;
  readonly name: string;
}

/** The result of picking images from disk: usable images, plus a quiet notice if any were skipped. */
export interface PickedDocImages {
  readonly images: ReadonlyArray<PickedDocImage>;
  readonly notice: string | null;
}

/** A reply, as the window sends it. */
export interface NewDocCommentReplyInput {
  readonly body: string;
  readonly mentionedUserIds: ReadonlyArray<string>;
}

/**
 * A doc's comments changed: read them again if that doc is on screen.
 * `docId` is `null` when any doc of the workspace's may have (a live
 * connection caught up after a gap).
 */
export interface DocCommentsChangedEvent {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docId: string | null;
}

/** Agents changed a doc, or somebody undid what they did; `docId` is `null` when a notice may have been lost. */
export type DocAgentRunsChangedEvent = DocCommentsChangedEvent;

/** Someone only on Slack, as the share picker shows them: never pickable. */
export interface DocShareSlackPerson {
  readonly id: string;
  readonly name: string;
}

/** What a doc's details read asks for beyond the doc and its access list. */
export interface DocDetailsReadOptions {
  /**
   * Each visible channel entry's `memberIds` (the move dialog's counts).
   * Off by default, so the share menu never reads who is in a channel.
   */
  readonly channelMembers?: boolean;
}

/** What an action answers: its value, or one calm sentence saying why not. Never a thrown error. */
export type DocsAnswer<A> =
  | { readonly status: "done"; readonly value: A }
  | { readonly status: "error"; readonly message: string };

/**
 * A doc's unsent edits saved as a new private doc: the new doc, and a
 * sentence to show once it opens (some of a deck's pictures could not be
 * kept), or `null`.
 */
export interface SavedDocCopy<D = DocEncoded> {
  readonly doc: D;
  readonly notice: string | null;
}

/**
 * What main pushes about an open doc. A `snapshot` replaces the window's
 * copy of the doc with its update (the first one when the doc opens,
 * built from this computer's cache, possibly empty; again after unsent
 * edits are discarded). An `update` is the room's edit, to apply as it is.
 * `presence` lists everyone in the doc (nobody while not live), and
 * `cursor` is someone else's caret or selection (`null`s once it left).
 * Neither is stored anywhere.
 */
export type DocSessionEvent =
  | {
      readonly kind: "snapshot";
      readonly sessionId: string;
      readonly update: Uint8Array;
      readonly state: DocSessionState;
    }
  | { readonly kind: "update"; readonly sessionId: string; readonly update: Uint8Array }
  | { readonly kind: "state"; readonly state: DocSessionState }
  | {
      readonly kind: "presence";
      readonly sessionId: string;
      readonly people: ReadonlyArray<DocPresencePerson>;
      /** The connections whose cursors may show: the window drops every other one. */
      readonly cursorConnections: ReadonlyArray<string>;
    }
  | { readonly kind: "cursor"; readonly sessionId: string; readonly cursor: DocRemoteCursor };

/** What opening a doc answers: its session, built from this computer's cache, or why not. */
export type DocOpenAnswer =
  | {
      readonly status: "opened";
      readonly sessionId: string;
      /** The doc as this computer has it, one Yjs update (possibly empty). */
      readonly snapshot: Uint8Array;
      readonly state: DocSessionState;
    }
  | { readonly status: "error"; readonly message: string };

/**
 * What `window.zeke` offers for docs. Each call names the workspace it
 * acts on; the main process asks the server with that account's token.
 */
export interface DocsZekeApi {
  /** The selected workspace's docs, as main holds them. */
  docs(): Promise<DocsViewEncoded>;
  /** Reads the workspace's docs again (Try again). */
  refreshDocs(accountId: string, workspaceId: string): Promise<DocsViewEncoded>;
  /**
   * A new document in Personal, optionally titled and in a folder: a prose
   * doc, untitled, when `kind` is left out; another kind starts as
   * `createSpaceDoc`'s does.
   */
  createDoc(
    accountId: string,
    workspaceId: string,
    request: {
      readonly title?: string;
      readonly folderId?: string | null;
      readonly kind?: CreatableDocKind;
    },
  ): Promise<DocsAnswer<DocEncoded>>;
  /**
   * A new document in a Space (its editors only): "Untitled doc", or with
   * `kind: "sheets"` "Untitled sheet" with one empty sheet.
   */
  createSpaceDoc(
    accountId: string,
    workspaceId: string,
    spaceId: string,
    kind?: CreatableDocKind,
    /** The Space's folder it is made in; its top without one. */
    folderId?: string | null,
  ): Promise<DocsAnswer<DocEncoded>>;
  renameDoc(
    accountId: string,
    workspaceId: string,
    docId: string,
    title: string,
  ): Promise<DocsAnswer<DocEncoded>>;
  moveDoc(
    accountId: string,
    workspaceId: string,
    docId: string,
    folderId: string | null,
  ): Promise<DocsAnswer<DocEncoded>>;
  /**
   * Puts a document of the Space `spaceId` in one of its folders, or out of
   * any (its editors); refused once the doc is in another Space.
   */
  setDocSpaceFolder(
    accountId: string,
    workspaceId: string,
    docId: string,
    folderId: string | null,
    spaceId: string,
  ): Promise<DocsAnswer<DocEncoded>>;
  /**
   * Puts the doc right after another item of `place`, where the window has
   * it, or on top with `null`; refused once the doc is anywhere else.
   */
  arrangeDoc(
    accountId: string,
    workspaceId: string,
    docId: string,
    after: PlacedItem | null,
    place: ExpectedDocPlace,
  ): Promise<DocsAnswer<DocEncoded>>;
  /** Deletes the doc for everyone; closes it here if open. */
  deleteDoc(accountId: string, workspaceId: string, docId: string): Promise<DocsAnswer<null>>;
  createDocFolder(
    accountId: string,
    workspaceId: string,
    name: string,
  ): Promise<DocsAnswer<DocFolderEncoded>>;
  renameDocFolder(
    accountId: string,
    workspaceId: string,
    folderId: string,
    name: string,
  ): Promise<DocsAnswer<DocFolderEncoded>>;
  /** Puts the folder right after another of the person's own docs and folders, or on top. */
  arrangeDocFolder(
    accountId: string,
    workspaceId: string,
    folderId: string,
    after: PlacedItem | null,
  ): Promise<DocsAnswer<DocFolderEncoded>>;
  deleteDocFolder(
    accountId: string,
    workspaceId: string,
    folderId: string,
  ): Promise<DocsAnswer<null>>;
  /** One doc with its owner and access list. */
  getDocDetails(
    accountId: string,
    workspaceId: string,
    docId: string,
    options?: DocDetailsReadOptions,
  ): Promise<DocsAnswer<DocDetailsEncoded>>;
  shareDoc(
    accountId: string,
    workspaceId: string,
    docId: string,
    target: DocShareTarget,
    role: DocRole,
  ): Promise<DocsAnswer<DocDetailsEncoded>>;
  unshareDoc(
    accountId: string,
    workspaceId: string,
    docId: string,
    target: DocShareTarget,
  ): Promise<DocsAnswer<DocDetailsEncoded>>;
  /** Removes every entry from the doc's access list, or takes it out of its Space; it is Private again. */
  makeDocPrivate(
    accountId: string,
    workspaceId: string,
    docId: string,
  ): Promise<DocsAnswer<DocDetailsEncoded>>;
  /**
   * Moves a doc of the person's own into a Space where they can edit, or
   * from one Space to another; its access list and public link end.
   */
  moveDocToSpace(
    accountId: string,
    workspaceId: string,
    docId: string,
    spaceId: string,
    /** The Space's folder it goes in; its top without one. */
    folderId?: string | null,
  ): Promise<DocsAnswer<DocDetailsEncoded>>;
  /**
   * Turns the doc's public link on or off; its owner and editors only.
   * Turning it on again gives a new address.
   */
  setDocPublicLink(
    accountId: string,
    workspaceId: string,
    docId: string,
    enabled: boolean,
  ): Promise<DocsAnswer<DocDetailsEncoded>>;
  /**
   * People only on Slack whose name holds `query`, for the share picker to
   * show greyed out. Empty for a guest, and when Slack is not connected.
   */
  searchDocShareSlackPeople(
    accountId: string,
    workspaceId: string,
    query: string,
  ): Promise<ReadonlyArray<DocShareSlackPerson>>;
  /**
   * Opens a doc: answers at once with this computer's copy, then keeps it
   * live (`onDocSessionEvent`). Opening another doc closes this one.
   */
  openDoc(accountId: string, workspaceId: string, docId: string): Promise<DocOpenAnswer>;
  closeDoc(sessionId: string): Promise<void>;
  /** Sends one Yjs update the person made in the open doc; never waits. */
  sendDocUpdate(sessionId: string, update: Uint8Array): void;
  /**
   * Sends the person's place in the open doc: a caret or selection, their
   * cells in a workbook, or `null` when it left the doc; never waits.
   */
  sendDocCursor(sessionId: string, place: DocLocalPlace): void;
  /**
   * After access ended or the doc was deleted with unsent edits: saves
   * this computer's copy as a new Private doc titled after `title`
   * ("… (copy)"), and forgets the old one's edits.
   */
  saveUnsentDocCopy(
    accountId: string,
    workspaceId: string,
    docId: string,
    title: string,
  ): Promise<DocsAnswer<SavedDocCopy>>;
  /** Forgets this computer's unsent edits of the doc (and its saved copy). */
  discardUnsentDocUpdates(
    accountId: string,
    workspaceId: string,
    docId: string,
  ): Promise<DocsAnswer<null>>;
  /**
   * The doc's comments, open and resolved. Only for someone with `comment`
   * or `edit`: a viewer is refused, and the window never asks for them.
   */
  listDocComments(
    accountId: string,
    workspaceId: string,
    docId: string,
  ): Promise<DocsAnswer<DocCommentListEncoded>>;
  /** A new comment; the doc's room marks its text and sends the mark live. */
  createDocComment(
    accountId: string,
    workspaceId: string,
    docId: string,
    input: NewDocCommentInput,
  ): Promise<DocsAnswer<DocCommentEncoded>>;
  replyToDocComment(
    accountId: string,
    workspaceId: string,
    docId: string,
    commentId: string,
    input: NewDocCommentReplyInput,
  ): Promise<DocsAnswer<DocCommentReplyEncoded>>;
  /** Resolves the comment, or reopens it (`false`). */
  setDocCommentResolved(
    accountId: string,
    workspaceId: string,
    docId: string,
    commentId: string,
    resolved: boolean,
  ): Promise<DocsAnswer<DocCommentEncoded>>;
  /** What agents changed in a Space's prose doc, turn by turn, the latest first. */
  listDocAgentRuns(
    accountId: string,
    workspaceId: string,
    docId: string,
  ): Promise<DocsAnswer<DocAgentRunListEncoded>>;
  /** One of them with where its changes are, and for its editors what was there before. */
  getDocAgentRun(
    accountId: string,
    workspaceId: string,
    docId: string,
    runId: string,
  ): Promise<DocsAnswer<DocAgentRunDetailEncoded>>;
  /** Takes back what nobody edited since; editors only. */
  undoDocAgentRun(
    accountId: string,
    workspaceId: string,
    docId: string,
    runId: string,
  ): Promise<DocsAnswer<DocAgentRunDetailEncoded>>;
  /**
   * The doc's older versions, newest first, without their Yjs state. For
   * anyone who may open the doc.
   */
  listDocVersions(
    accountId: string,
    workspaceId: string,
    docId: string,
  ): Promise<DocsAnswer<DocVersionListEncoded>>;
  /** One older version with its Yjs state (a whole update, base64), to show read-only. */
  getDocVersion(
    accountId: string,
    workspaceId: string,
    docId: string,
    versionId: string,
  ): Promise<DocsAnswer<DocVersionDetailEncoded>>;
  /**
   * Opens an older version as a brand-new Private doc of the person's own;
   * the doc it came from stays as it is. Nothing replaces a live doc.
   */
  copyDocVersion(
    accountId: string,
    workspaceId: string,
    docId: string,
    versionId: string,
  ): Promise<DocsAnswer<DocEncoded>>;
  /**
   * Settings › Docs, for the workspace's owners and admins (the server
   * refuses anyone else): whether its docs may have public links, and
   * every doc with one on, most recently turned on first.
   */
  listWorkspacePublicDocLinks(
    accountId: string,
    workspaceId: string,
  ): Promise<DocsAnswer<WorkspacePublicDocLinksEncoded>>;
  /**
   * Turns public links on or off for the whole workspace; off turns every
   * doc's link off at once. The workspaces are read again after it, so
   * the switch shows the server's answer.
   */
  setWorkspacePublicDocLinks(
    accountId: string,
    workspaceId: string,
    enabled: boolean,
  ): Promise<DocsAnswer<WorkspacePublicDocLinksEncoded>>;
  /** Turns one doc's public link off, whether or not the person has the doc. */
  revokeWorkspacePublicDocLink(
    accountId: string,
    workspaceId: string,
    docId: string,
  ): Promise<DocsAnswer<WorkspacePublicDocLinksEncoded>>;
  /**
   * Adds an image to the doc from its bytes (editors only); answers the
   * image's id and sides, read by the server from the bytes.
   */
  uploadDocImage(request: {
    readonly accountId: string;
    readonly workspaceId: string;
    readonly docId: string;
    readonly bytes: Uint8Array;
  }): Promise<DocsAnswer<DocImageUploadedEncoded>>;
  /**
   * Opens the system's picker for PNG, JPEG, GIF and WebP images (several
   * unless `multiple` is `false`). Each image is read only once its size
   * fits a doc; nothing when the picker is cancelled.
   */
  pickDocImages(request: { readonly multiple?: boolean }): Promise<DocsAnswer<PickedDocImages>>;
  /**
   * Saves one image of the doc where the person chooses in the system's
   * Save dialog, marked as downloaded from the Internet.
   */
  saveDocImage(request: {
    readonly accountId: string;
    readonly workspaceId: string;
    readonly docId: string;
    readonly imageId: string;
    readonly suggestedName?: string;
  }): Promise<DocsAnswer<"saved" | "canceled">>;
  /**
   * Every link preview the doc lists, for anyone who may open it (viewers
   * and commenters too); empty while the workspace shows no previews.
   */
  listDocLinkPreviews(request: {
    readonly accountId: string;
    readonly workspaceId: string;
    readonly docId: string;
  }): Promise<DocsAnswer<ReadonlyArray<DocLinkPreviewEncoded>>>;
  /**
   * Has the server read `url`'s page and list it on the doc (editors
   * only); `null` while previews are off or none could be read.
   */
  resolveDocLinkPreview(request: {
    readonly accountId: string;
    readonly workspaceId: string;
    readonly docId: string;
    readonly url: string;
  }): Promise<DocsAnswer<DocLinkPreviewResolvedEncoded | null>>;
  /** Calls `listener` whenever {@link DocAgentRunsChangedEvent} says so; returns a function that stops it. */
  onDocAgentRunsChanged(listener: (event: DocAgentRunsChangedEvent) => void): () => void;
  /** Calls `listener` whenever a doc's comments changed; returns a function that stops it. */
  onDocCommentsChanged(listener: (event: DocCommentsChangedEvent) => void): () => void;
  /** Calls `listener` with every new docs view; returns a function that stops it. */
  onDocsChanged(listener: (view: DocsViewEncoded) => void): () => void;
  /** Calls `listener` with every event of the open doc; returns a function that stops it. */
  onDocSessionEvent(listener: (event: DocSessionEvent) => void): () => void;
}

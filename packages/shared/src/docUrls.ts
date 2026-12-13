/**
 * The addresses of a doc and its live connection, in a file that imports
 * nothing, so the iPhone app can reach a doc's room without bundling
 * Effect. `Docs.ts` re-exports them with the rest of the docs contracts.
 *
 * Every id in a path is percent-encoded into its own segment, as in
 * `workspacePath` (`Workspaces.ts`), whose `/api/workspaces` prefix this
 * repeats, as `workspaceIcons.ts` does.
 */

/** `GET` lists the person's docs and their own folders (`DocList`); `POST` creates a doc. */
export const workspaceDocsPath = (workspaceId: string) =>
  `/api/workspaces/${encodeURIComponent(workspaceId)}/docs`;

/** One doc: `GET` reads it with its access list, `PATCH` renames it, `DELETE` deletes it. */
export const docPath = (workspaceId: string, docId: string) =>
  `${workspaceDocsPath(workspaceId)}/${encodeURIComponent(docId)}`;

/**
 * `GET` with `Upgrade: websocket` and a bearer token opens the doc's live
 * connection (the frames are in `docSyncProtocol.ts`).
 */
export const docLiveSocketPath = (workspaceId: string, docId: string) =>
  `${docPath(workspaceId, docId)}/live`;

/**
 * `POST` with a bearer token reads the person's access to the doc again
 * and hands it to the doc's room; answers `DocLiveChecked` (`Docs.ts`). An
 * open doc calls it every `docCheckIntervalSeconds`.
 */
export const docLiveCheckPath = (workspaceId: string, docId: string) =>
  `${docLiveSocketPath(workspaceId, docId)}/check`;

/**
 * The WebSocket address of a doc on the server at `serverOrigin`: the same
 * host, with `ws:` for `http:` and `wss:` for `https:`, as `liveSocketUrl`.
 * The scheme is swapped in the string: React Native's `URL` cannot set
 * `protocol`.
 */
export const docLiveSocketUrl = (serverOrigin: string, workspaceId: string, docId: string) =>
  new URL(docLiveSocketPath(workspaceId, docId), serverOrigin)
    .toString()
    .replace(/^https:/, "wss:")
    .replace(/^http:/, "ws:");

/** `POST` with an image's bytes adds it to the doc (`DocImageUploaded`); editors only. */
export const docImagesPath = (workspaceId: string, docId: string) =>
  `${docPath(workspaceId, docId)}/images`;

/** `GET` answers one image's bytes, for anyone who may open the doc. */
export const docImagePath = (workspaceId: string, docId: string, imageId: string) =>
  `${docImagesPath(workspaceId, docId)}/${encodeURIComponent(imageId)}`;

/**
 * `GET` lists every page the doc's preview blocks may name
 * (`DocLinkPreviewList`), for anyone who may open the doc; empty while the
 * workspace shows no link previews. It never makes the server read a page.
 */
export const docLinkPreviewsPath = (workspaceId: string, docId: string) =>
  `${docPath(workspaceId, docId)}/link-previews`;

/**
 * `POST` with `ResolveDocLinkPreviewRequest` reads a link's page (or the
 * workspace's cached read of it), lists it on the doc and answers
 * `DocLinkPreviewResolved`; editors only.
 */
export const docLinkPreviewsResolvePath = (workspaceId: string, docId: string) =>
  `${docLinkPreviewsPath(workspaceId, docId)}/resolve`;

/** `GET` answers a listed page's image or its site's icon, for anyone who may open the doc. */
export const docLinkPreviewPicturePath = (
  workspaceId: string,
  docId: string,
  pageId: string,
  picture: "image" | "icon",
) =>
  `${docLinkPreviewsPath(workspaceId, docId)}/${encodeURIComponent(pageId)}/${encodeURIComponent(picture)}`;

/** The public page's address of one image of its doc. */
export const publicDocImagePath = (token: string, imageId: string) =>
  `/p/${encodeURIComponent(token)}/images/${encodeURIComponent(imageId)}`;

/** The public page's address of a listed link preview page's image or icon. */
export const publicDocLinkPreviewPicturePath = (
  token: string,
  pageId: string,
  picture: "image" | "icon",
) =>
  `/p/${encodeURIComponent(token)}/link-previews/${encodeURIComponent(pageId)}/${encodeURIComponent(picture)}`;

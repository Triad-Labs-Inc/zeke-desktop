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

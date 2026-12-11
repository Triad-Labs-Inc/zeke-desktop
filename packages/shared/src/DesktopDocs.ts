import { Schema } from "effect";
import { Doc, DocFolder } from "./Docs.ts";

/**
 * Where loading the selected workspace's docs stands: not asked yet, the
 * list out, a list shown, or the load failed (`error` then says why,
 * plainly; a list read from this computer's cache still shows).
 */
export const DocsStatus = Schema.Literals(["idle", "loading", "loaded", "error"]);

export type DocsStatus = typeof DocsStatus.Type;

/**
 * The selected workspace's docs and the person's folders, as the desktop
 * window shows them (`Docs` in the main process keeps them, and keeps
 * them live): first from this computer's cache, then from the server.
 */
export const DocsWorkspaceView = Schema.Struct({
  accountId: Schema.String,
  workspaceId: Schema.String,
  /** Most recently changed first, as the server lists them. */
  docs: Schema.Array(Doc),
  folders: Schema.Array(DocFolder),
  status: DocsStatus,
  /** Whether what shows was read from this computer, and the server has not answered yet. */
  fromCache: Schema.Boolean,
  /** Whether a background reload is out over the shown list. */
  reloading: Schema.Boolean,
  /** Why the last load failed, as a plain sentence, or `null`. */
  error: Schema.NullOr(Schema.String),
  /** The docs with edits made on this computer that their room has not stored yet. */
  unsentDocIds: Schema.Array(Schema.String),
});

export type DocsWorkspaceView = typeof DocsWorkspaceView.Type;

/** What the window gets of docs: the selected workspace's, or `null` with none. */
export const DocsView = Schema.TaggedStruct("DocsView", {
  workspace: Schema.NullOr(DocsWorkspaceView),
});

export type DocsView = typeof DocsView.Type;
export type DocsViewEncoded = typeof DocsView.Encoded;

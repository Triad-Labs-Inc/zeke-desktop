import {
  CreateDocFolderRequest,
  CreateDocRequest,
  Doc,
  DocDeleted,
  DocDetails,
  DocFolder,
  DocFolderDeleted,
  docFolderPath,
  docFolderPlacePath,
  DocList,
  DocLiveChecked,
  docLiveCheckPath,
  docPath,
  docMakePrivatePath,
  docSharePath,
  docUnsharePath,
  MoveDocRequest,
  RenameDocFolderRequest,
  RenameDocRequest,
  ShareDocRequest,
  UnshareDocRequest,
  workspaceDocFoldersPath,
  workspaceDocsPath,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import { docNotAllowed, noSuchDoc, noSuchDocFolder, noSuchWorkspace } from "../serverRefusals.ts";
import {
  bearer,
  bodylessJsonRequest,
  encodeBody,
  jsonRequest,
  type ServerApiTransport,
} from "./transport.ts";
import type { DocsCallFailure } from "./types.ts";

const decodeDoc = Schema.decodeUnknownEffect(Doc);
const decodeDocDetails = Schema.decodeUnknownEffect(DocDetails);
const decodeDocList = Schema.decodeUnknownEffect(DocList);
const decodeDocFolder = Schema.decodeUnknownEffect(DocFolder);
const decodeDocDeleted = Schema.decodeUnknownEffect(DocDeleted);
const decodeDocFolderDeleted = Schema.decodeUnknownEffect(DocFolderDeleted);
const decodeDocLiveChecked = Schema.decodeUnknownEffect(DocLiveChecked);
const encodeCreateDoc = Schema.encodeEffect(CreateDocRequest);
const encodeRenameDoc = Schema.encodeEffect(RenameDocRequest);
const encodeMoveDoc = Schema.encodeEffect(MoveDocRequest);
const encodeShareDoc = Schema.encodeEffect(ShareDocRequest);
const encodeUnshareDoc = Schema.encodeEffect(UnshareDocRequest);
const encodeCreateFolder = Schema.encodeEffect(CreateDocFolderRequest);
const encodeRenameFolder = Schema.encodeEffect(RenameDocFolderRequest);

/** What a doc route can refuse with, besides a role on the workspace and a bad request. */
const docRefusals = [noSuchWorkspace, noSuchDoc, docNotAllowed];
/** What a folder route can refuse with, likewise. */
const folderRefusals = [noSuchWorkspace, noSuchDocFolder];

/**
 * The doc and doc folder routes (`packages/shared/src/Docs.ts`). The
 * server decides who has a doc; a doc another person may not see answers
 * `DocNotFound`, never a different refusal, so nothing here can tell them
 * apart either. No doc's text goes through these: it lives in the doc's
 * room (`docs/DocSync.ts`).
 */
export interface DocsApi {
  /** The person's docs, most recently changed first, and their folders. */
  listDocs(token: string, workspaceId: string): Effect.Effect<DocList, DocsCallFailure>;
  /** One doc with its owner and access list. */
  getDoc(
    token: string,
    workspaceId: string,
    docId: string,
  ): Effect.Effect<DocDetails, DocsCallFailure>;
  /** A new Private doc of the person's own. */
  createDoc(
    token: string,
    workspaceId: string,
    request: typeof CreateDocRequest.Type,
  ): Effect.Effect<Doc, DocsCallFailure>;
  renameDoc(
    token: string,
    workspaceId: string,
    docId: string,
    title: string,
  ): Effect.Effect<Doc, DocsCallFailure>;
  /** Moves the doc into one of its owner's folders, or out (`null`). */
  moveDoc(
    token: string,
    workspaceId: string,
    docId: string,
    folderId: string | null,
  ): Effect.Effect<Doc, DocsCallFailure>;
  deleteDoc(
    token: string,
    workspaceId: string,
    docId: string,
  ): Effect.Effect<DocDeleted, DocsCallFailure>;
  shareDoc(
    token: string,
    workspaceId: string,
    docId: string,
    request: typeof ShareDocRequest.Type,
  ): Effect.Effect<DocDetails, DocsCallFailure>;
  unshareDoc(
    token: string,
    workspaceId: string,
    docId: string,
    request: typeof UnshareDocRequest.Type,
  ): Effect.Effect<DocDetails, DocsCallFailure>;
  makeDocPrivate(
    token: string,
    workspaceId: string,
    docId: string,
  ): Effect.Effect<DocDetails, DocsCallFailure>;
  createDocFolder(
    token: string,
    workspaceId: string,
    name: string,
  ): Effect.Effect<DocFolder, DocsCallFailure>;
  renameDocFolder(
    token: string,
    workspaceId: string,
    folderId: string,
    name: string,
  ): Effect.Effect<DocFolder, DocsCallFailure>;
  /** Deletes the folder; its docs move to the top level. */
  deleteDocFolder(
    token: string,
    workspaceId: string,
    folderId: string,
  ): Effect.Effect<DocFolderDeleted, DocsCallFailure>;
  /**
   * Reads the person's access to the doc again and hands it to the doc's
   * room, which keeps an open connection for another deadline. Also how
   * the app learns why a connection did not open.
   */
  checkDocLive(
    token: string,
    workspaceId: string,
    docId: string,
  ): Effect.Effect<DocLiveChecked, DocsCallFailure>;
}

export const makeDocsApi = ({ sendReadingRefusals }: ServerApiTransport): DocsApi => ({
  listDocs: (token, workspaceId) =>
    sendReadingRefusals(
      workspaceDocsPath(workspaceId),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeDocList,
    ),

  getDoc: (token, workspaceId, docId) =>
    sendReadingRefusals(
      docPath(workspaceId, docId),
      { method: "GET", headers: bearer(token) },
      docRefusals,
      decodeDocDetails,
    ),

  createDoc: (token, workspaceId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeCreateDoc(request));
      return yield* sendReadingRefusals(
        workspaceDocsPath(workspaceId),
        jsonRequest("POST", body, bearer(token)),
        // A folder that is not the person's answers `DocFolderNotFound`.
        [noSuchWorkspace, noSuchDocFolder],
        decodeDoc,
      );
    }),

  renameDoc: (token, workspaceId, docId, title) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeRenameDoc({ title }));
      return yield* sendReadingRefusals(
        docPath(workspaceId, docId),
        jsonRequest("PATCH", body, bearer(token)),
        docRefusals,
        decodeDoc,
      );
    }),

  moveDoc: (token, workspaceId, docId, folderId) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeMoveDoc({ folderId }));
      return yield* sendReadingRefusals(
        docFolderPlacePath(workspaceId, docId),
        jsonRequest("PUT", body, bearer(token)),
        [...docRefusals, noSuchDocFolder],
        decodeDoc,
      );
    }),

  deleteDoc: (token, workspaceId, docId) =>
    sendReadingRefusals(
      docPath(workspaceId, docId),
      bodylessJsonRequest("DELETE", bearer(token)),
      docRefusals,
      decodeDocDeleted,
    ),

  shareDoc: (token, workspaceId, docId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeShareDoc(request));
      return yield* sendReadingRefusals(
        docSharePath(workspaceId, docId),
        jsonRequest("POST", body, bearer(token)),
        docRefusals,
        decodeDocDetails,
      );
    }),

  unshareDoc: (token, workspaceId, docId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeUnshareDoc(request));
      return yield* sendReadingRefusals(
        docUnsharePath(workspaceId, docId),
        jsonRequest("POST", body, bearer(token)),
        docRefusals,
        decodeDocDetails,
      );
    }),

  makeDocPrivate: (token, workspaceId, docId) =>
    sendReadingRefusals(
      docMakePrivatePath(workspaceId, docId),
      bodylessJsonRequest("POST", bearer(token)),
      docRefusals,
      decodeDocDetails,
    ),

  createDocFolder: (token, workspaceId, name) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeCreateFolder({ name }));
      return yield* sendReadingRefusals(
        workspaceDocFoldersPath(workspaceId),
        jsonRequest("POST", body, bearer(token)),
        [noSuchWorkspace],
        decodeDocFolder,
      );
    }),

  renameDocFolder: (token, workspaceId, folderId, name) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeRenameFolder({ name }));
      return yield* sendReadingRefusals(
        docFolderPath(workspaceId, folderId),
        jsonRequest("PATCH", body, bearer(token)),
        folderRefusals,
        decodeDocFolder,
      );
    }),

  deleteDocFolder: (token, workspaceId, folderId) =>
    sendReadingRefusals(
      docFolderPath(workspaceId, folderId),
      bodylessJsonRequest("DELETE", bearer(token)),
      folderRefusals,
      decodeDocFolderDeleted,
    ),

  checkDocLive: (token, workspaceId, docId) =>
    sendReadingRefusals(
      docLiveCheckPath(workspaceId, docId),
      bodylessJsonRequest("POST", bearer(token)),
      [noSuchWorkspace, noSuchDoc],
      decodeDocLiveChecked,
    ),
});

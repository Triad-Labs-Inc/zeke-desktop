import {
  ArrangeRequest,
  CreateDocCommentReplyRequest,
  CreateDocCommentRequest,
  CreateDocFolderRequest,
  CreateDocRequest,
  Doc,
  DocComment,
  DocCommentList,
  DocCommentReply,
  docCommentRepliesPath,
  docCommentResolvePath,
  docCommentsPath,
  docChannelMembersQueryName,
  DocAgentCallCheck,
  docAgentCallPath,
  type BoardAgentEditAnswer,
  BoardAgentEditAnswer as BoardAgentEditAnswerSchema,
  type DeckAgentEditAnswer,
  DeckAgentEditAnswer as DeckAgentEditAnswerSchema,
  type WorkbookAgentEditAnswer,
  WorkbookAgentEditAnswer as WorkbookAgentEditAnswerSchema,
  type DocAgentEditAnswer,
  DocAgentEditAnswer as DocAgentEditAnswerSchema,
  DocAgentRunDetail,
  DocAgentRunList,
  docAgentRunPath,
  docAgentRunsPath,
  docAgentRunUndoPath,
  DocDeleted,
  DocDetails,
  DocFolder,
  DocFolderDeleted,
  docFolderPath,
  docFolderPlacePath,
  docFolderPositionPath,
  DocList,
  DocLiveChecked,
  EditBoardWithAgentRequest,
  EditDeckWithAgentRequest,
  EditWorkbookWithAgentRequest,
  EditDocWithAgentRequest,
  docLiveCheckPath,
  docPath,
  docMakePrivatePath,
  docPublicLinkPath,
  docSharePath,
  docUnsharePath,
  MoveDocRequest,
  type PlacedItem,
  RenameDocFolderRequest,
  RenameDocRequest,
  ResolveDocCommentRequest,
  SetDocPublicLinkRequest,
  ShareDocRequest,
  UnshareDocRequest,
  DocVersionDetail,
  DocVersionList,
  docVersionCopyPath,
  docVersionPath,
  docVersionsPath,
  SetWorkspacePublicDocLinksRequest,
  workspaceDocFoldersPath,
  workspaceDocsPath,
  workspacePublicDocLinkPath,
  WorkspacePublicDocLinks,
  workspacePublicDocLinksPath,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import {
  docAgentChangeTooLarge,
  docNotAllowed,
  docPlaceChanged,
  noSuchDoc,
  noSuchDocAgentRun,
  noSuchDocComment,
  noSuchDocFolder,
  noSuchDocVersion,
  noSuchPublicDocLink,
  noSuchWorkspace,
  publicDocLinksDisabled,
} from "../serverRefusals.ts";
import {
  bearer,
  bodylessJsonRequest,
  encodeBody,
  jsonRequest,
  type ServerApiTransport,
  wholeDocumentTimeout,
} from "./transport.ts";
import type { DocDetailsReadOptions } from "../../docsIpc.ts";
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
const encodeArrange = Schema.encodeEffect(ArrangeRequest);
const encodeShareDoc = Schema.encodeEffect(ShareDocRequest);
const encodeUnshareDoc = Schema.encodeEffect(UnshareDocRequest);
const encodeSetPublicLink = Schema.encodeEffect(SetDocPublicLinkRequest);
const encodeCreateFolder = Schema.encodeEffect(CreateDocFolderRequest);
const encodeRenameFolder = Schema.encodeEffect(RenameDocFolderRequest);
const decodeDocComment = Schema.decodeUnknownEffect(DocComment);
const decodeDocCommentList = Schema.decodeUnknownEffect(DocCommentList);
const decodeDocCommentReply = Schema.decodeUnknownEffect(DocCommentReply);
const encodeCreateComment = Schema.encodeEffect(CreateDocCommentRequest);
const encodeCreateReply = Schema.encodeEffect(CreateDocCommentReplyRequest);
const encodeResolveComment = Schema.encodeEffect(ResolveDocCommentRequest);
const decodeDocVersionList = Schema.decodeUnknownEffect(DocVersionList);
const decodeDocVersionDetail = Schema.decodeUnknownEffect(DocVersionDetail);
const decodeAgentRunList = Schema.decodeUnknownEffect(DocAgentRunList);
const decodeAgentRunDetail = Schema.decodeUnknownEffect(DocAgentRunDetail);
const decodeAgentCallCheck = Schema.decodeUnknownEffect(DocAgentCallCheck);
const decodeAgentEditAnswer = Schema.decodeUnknownEffect(DocAgentEditAnswerSchema);
const decodeBoardAgentEditAnswer = Schema.decodeUnknownEffect(BoardAgentEditAnswerSchema);
const decodeDeckAgentEditAnswer = Schema.decodeUnknownEffect(DeckAgentEditAnswerSchema);
const decodeWorkbookAgentEditAnswer = Schema.decodeUnknownEffect(WorkbookAgentEditAnswerSchema);
const encodeAgentEdit = Schema.encodeEffect(EditDocWithAgentRequest);
const encodeBoardAgentEdit = Schema.encodeEffect(EditBoardWithAgentRequest);
const encodeDeckAgentEdit = Schema.encodeEffect(EditDeckWithAgentRequest);
const encodeWorkbookAgentEdit = Schema.encodeEffect(EditWorkbookWithAgentRequest);
const decodePublicLinks = Schema.decodeUnknownEffect(WorkspacePublicDocLinks);
const encodeSetPublicLinks = Schema.encodeEffect(SetWorkspacePublicDocLinksRequest);

/** What a doc route can refuse with, besides a role on the workspace and a bad request. */
const docRefusals = [noSuchWorkspace, noSuchDoc, docNotAllowed];
/** What a route of one comment can refuse with, likewise. */
const commentRefusals = [...docRefusals, noSuchDocComment];
/** What a route of one kept version can refuse with, likewise. */
const versionRefusals = [...docRefusals, noSuchDocVersion];
/** What a route of one run of an agent can refuse with, likewise. */
const agentRunRefusals = [...docRefusals, noSuchDocAgentRun];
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
    options?: DocDetailsReadOptions,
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
  /** Turns the doc's public link on (a new address each time) or off; its owner and editors only. */
  setDocPublicLink(
    token: string,
    workspaceId: string,
    docId: string,
    enabled: boolean,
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
  /** Puts the folder right after another of the person's own docs and folders, or on top. */
  arrangeDocFolder(
    token: string,
    workspaceId: string,
    folderId: string,
    after: PlacedItem | null,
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
  /**
   * The doc's comments, open and resolved, with their replies. A viewer is
   * refused (`DocActionNotAllowed`): comments are for `comment` and `edit`.
   */
  listDocComments(
    token: string,
    workspaceId: string,
    docId: string,
  ): Effect.Effect<DocCommentList, DocsCallFailure>;
  /** A new comment; with an anchor, the doc's room marks the text itself. */
  createDocComment(
    token: string,
    workspaceId: string,
    docId: string,
    request: typeof CreateDocCommentRequest.Type,
  ): Effect.Effect<DocComment, DocsCallFailure>;
  replyToDocComment(
    token: string,
    workspaceId: string,
    docId: string,
    commentId: string,
    request: typeof CreateDocCommentReplyRequest.Type,
  ): Effect.Effect<DocCommentReply, DocsCallFailure>;
  /** Resolves the comment, or reopens it (`false`). */
  setDocCommentResolved(
    token: string,
    workspaceId: string,
    docId: string,
    commentId: string,
    resolved: boolean,
  ): Effect.Effect<DocComment, DocsCallFailure>;
  /** The doc's kept versions, newest first, without their state. */
  listDocVersions(
    token: string,
    workspaceId: string,
    docId: string,
  ): Effect.Effect<DocVersionList, DocsCallFailure>;
  /** One kept version with its Yjs state in base64. */
  getDocVersion(
    token: string,
    workspaceId: string,
    docId: string,
    versionId: string,
  ): Effect.Effect<DocVersionDetail, DocsCallFailure>;
  /** Opens the version as a brand-new Private doc of the person's own; answers that doc. */
  copyDocVersion(
    token: string,
    workspaceId: string,
    docId: string,
    versionId: string,
  ): Effect.Effect<Doc, DocsCallFailure>;
  /** What agents changed in the doc, turn by turn, the latest first; for everyone who has it. */
  listDocAgentRuns(
    token: string,
    workspaceId: string,
    docId: string,
  ): Effect.Effect<DocAgentRunList, DocsCallFailure>;
  /** One of them with where its changes are. */
  getDocAgentRun(
    token: string,
    workspaceId: string,
    docId: string,
    runId: string,
  ): Effect.Effect<DocAgentRunDetail, DocsCallFailure>;
  /** Takes back what nobody edited since; the same answer when it was undone before. */
  undoDocAgentRun(
    token: string,
    workspaceId: string,
    docId: string,
    runId: string,
  ): Effect.Effect<DocAgentRunDetail, DocsCallFailure>;
  /** Changes the doc as an agent of the person; done once for one `callId`. */
  editDocWithAgent(
    token: string,
    workspaceId: string,
    docId: string,
    request: EditDocWithAgentRequest,
  ): Effect.Effect<DocAgentEditAnswer, DocsCallFailure>;
  /** The same for a whiteboard. */
  editBoardWithAgent(
    token: string,
    workspaceId: string,
    docId: string,
    request: EditBoardWithAgentRequest,
  ): Effect.Effect<BoardAgentEditAnswer, DocsCallFailure>;
  /** The same for a deck. */
  editDeckWithAgent(
    token: string,
    workspaceId: string,
    docId: string,
    request: EditDeckWithAgentRequest,
  ): Effect.Effect<DeckAgentEditAnswer, DocsCallFailure>;
  /** The same for a workbook. */
  editWorkbookWithAgent(
    token: string,
    workspaceId: string,
    docId: string,
    request: EditWorkbookWithAgentRequest,
  ): Effect.Effect<WorkbookAgentEditAnswer, DocsCallFailure>;
  /** What became of such a call of the person's, when its answer never came. */
  checkDocAgentCall(
    token: string,
    workspaceId: string,
    docId: string,
    callId: string,
  ): Effect.Effect<DocAgentCallCheck, DocsCallFailure>;
  /**
   * The workspace's public links switch and every doc with a link on, by
   * title; owners and admins only (`WorkspaceActionNotAllowed` for the
   * rest).
   */
  listWorkspacePublicDocLinks(
    token: string,
    workspaceId: string,
  ): Effect.Effect<WorkspacePublicDocLinks, DocsCallFailure>;
  /** Turns public links on or off for the workspace; off turns every link off. */
  setWorkspacePublicDocLinks(
    token: string,
    workspaceId: string,
    enabled: boolean,
  ): Effect.Effect<WorkspacePublicDocLinks, DocsCallFailure>;
  /**
   * Turns one doc's public link off, whether or not the person has the
   * doc; `PublicDocLinkNotFound` for every doc without one.
   */
  revokeWorkspacePublicDocLink(
    token: string,
    workspaceId: string,
    docId: string,
  ): Effect.Effect<WorkspacePublicDocLinks, DocsCallFailure>;
}

export const makeDocsApi = ({ sendReadingRefusals }: ServerApiTransport): DocsApi => ({
  listDocs: (token, workspaceId) =>
    sendReadingRefusals(
      workspaceDocsPath(workspaceId),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeDocList,
    ),

  getDoc: (token, workspaceId, docId, options) =>
    sendReadingRefusals(
      options?.channelMembers === true
        ? `${docPath(workspaceId, docId)}?${docChannelMembersQueryName}=1`
        : docPath(workspaceId, docId),
      { method: "GET", headers: bearer(token) },
      docRefusals,
      decodeDocDetails,
    ),

  createDoc: (token, workspaceId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeCreateDoc(request));
      return yield* sendReadingRefusals(
        workspaceDocsPath(workspaceId),
        {
          ...jsonRequest("POST", body, bearer(token)),
          ...(request.seed === undefined ? {} : { timeout: wholeDocumentTimeout }),
        },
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

  setDocPublicLink: (token, workspaceId, docId, enabled) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeSetPublicLink({ enabled }));
      return yield* sendReadingRefusals(
        docPublicLinkPath(workspaceId, docId),
        jsonRequest("POST", body, bearer(token)),
        [...docRefusals, publicDocLinksDisabled],
        decodeDocDetails,
      );
    }),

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

  arrangeDocFolder: (token, workspaceId, folderId, after) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeArrange({ after }));
      return yield* sendReadingRefusals(
        docFolderPositionPath(workspaceId, folderId),
        jsonRequest("PUT", body, bearer(token)),
        [...folderRefusals, docPlaceChanged],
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

  listDocComments: (token, workspaceId, docId) =>
    sendReadingRefusals(
      docCommentsPath(workspaceId, docId),
      { method: "GET", headers: bearer(token) },
      docRefusals,
      decodeDocCommentList,
    ),

  createDocComment: (token, workspaceId, docId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeCreateComment(request));
      return yield* sendReadingRefusals(
        docCommentsPath(workspaceId, docId),
        jsonRequest("POST", body, bearer(token)),
        docRefusals,
        decodeDocComment,
      );
    }),

  replyToDocComment: (token, workspaceId, docId, commentId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeCreateReply(request));
      return yield* sendReadingRefusals(
        docCommentRepliesPath(workspaceId, docId, commentId),
        jsonRequest("POST", body, bearer(token)),
        commentRefusals,
        decodeDocCommentReply,
      );
    }),

  setDocCommentResolved: (token, workspaceId, docId, commentId, resolved) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeResolveComment({ resolved }));
      return yield* sendReadingRefusals(
        docCommentResolvePath(workspaceId, docId, commentId),
        jsonRequest("POST", body, bearer(token)),
        commentRefusals,
        decodeDocComment,
      );
    }),

  listDocVersions: (token, workspaceId, docId) =>
    sendReadingRefusals(
      docVersionsPath(workspaceId, docId),
      { method: "GET", headers: bearer(token) },
      docRefusals,
      decodeDocVersionList,
    ),

  getDocVersion: (token, workspaceId, docId, versionId) =>
    sendReadingRefusals(
      docVersionPath(workspaceId, docId, versionId),
      { method: "GET", headers: bearer(token) },
      versionRefusals,
      decodeDocVersionDetail,
    ),

  copyDocVersion: (token, workspaceId, docId, versionId) =>
    sendReadingRefusals(
      docVersionCopyPath(workspaceId, docId, versionId),
      jsonRequest("POST", "{}", bearer(token)),
      versionRefusals,
      decodeDoc,
    ),

  listDocAgentRuns: (token, workspaceId, docId) =>
    sendReadingRefusals(
      docAgentRunsPath(workspaceId, docId),
      { method: "GET", headers: bearer(token) },
      docRefusals,
      decodeAgentRunList,
    ),

  getDocAgentRun: (token, workspaceId, docId, runId) =>
    sendReadingRefusals(
      docAgentRunPath(workspaceId, docId, runId),
      { method: "GET", headers: bearer(token) },
      agentRunRefusals,
      decodeAgentRunDetail,
    ),

  undoDocAgentRun: (token, workspaceId, docId, runId) =>
    sendReadingRefusals(
      docAgentRunUndoPath(workspaceId, docId, runId),
      { ...jsonRequest("POST", "{}", bearer(token)), timeout: wholeDocumentTimeout },
      [...agentRunRefusals, docAgentChangeTooLarge],
      decodeAgentRunDetail,
    ),

  editDocWithAgent: (token, workspaceId, docId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeAgentEdit(request));
      return yield* sendReadingRefusals(
        docAgentRunsPath(workspaceId, docId),
        { ...jsonRequest("POST", body, bearer(token)), timeout: wholeDocumentTimeout },
        [...docRefusals, docPlaceChanged, docAgentChangeTooLarge],
        decodeAgentEditAnswer,
      );
    }),

  editBoardWithAgent: (token, workspaceId, docId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeBoardAgentEdit(request));
      return yield* sendReadingRefusals(
        docAgentRunsPath(workspaceId, docId),
        { ...jsonRequest("POST", body, bearer(token)), timeout: wholeDocumentTimeout },
        [...docRefusals, docPlaceChanged, docAgentChangeTooLarge],
        decodeBoardAgentEditAnswer,
      );
    }),

  editDeckWithAgent: (token, workspaceId, docId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeDeckAgentEdit(request));
      return yield* sendReadingRefusals(
        docAgentRunsPath(workspaceId, docId),
        { ...jsonRequest("POST", body, bearer(token)), timeout: wholeDocumentTimeout },
        [...docRefusals, docPlaceChanged, docAgentChangeTooLarge],
        decodeDeckAgentEditAnswer,
      );
    }),

  editWorkbookWithAgent: (token, workspaceId, docId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeWorkbookAgentEdit(request));
      return yield* sendReadingRefusals(
        docAgentRunsPath(workspaceId, docId),
        { ...jsonRequest("POST", body, bearer(token)), timeout: wholeDocumentTimeout },
        [...docRefusals, docPlaceChanged, docAgentChangeTooLarge],
        decodeWorkbookAgentEditAnswer,
      );
    }),

  checkDocAgentCall: (token, workspaceId, docId, callId) =>
    sendReadingRefusals(
      docAgentCallPath(workspaceId, docId, callId),
      { method: "GET", headers: bearer(token) },
      docRefusals,
      decodeAgentCallCheck,
    ),

  listWorkspacePublicDocLinks: (token, workspaceId) =>
    sendReadingRefusals(
      workspacePublicDocLinksPath(workspaceId),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodePublicLinks,
    ),

  setWorkspacePublicDocLinks: (token, workspaceId, enabled) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeSetPublicLinks({ enabled }));
      return yield* sendReadingRefusals(
        workspacePublicDocLinksPath(workspaceId),
        jsonRequest("PATCH", body, bearer(token)),
        [noSuchWorkspace],
        decodePublicLinks,
      );
    }),

  revokeWorkspacePublicDocLink: (token, workspaceId, docId) =>
    sendReadingRefusals(
      workspacePublicDocLinkPath(workspaceId, docId),
      bodylessJsonRequest("DELETE", bearer(token)),
      [noSuchWorkspace, noSuchPublicDocLink],
      decodePublicLinks,
    ),
});

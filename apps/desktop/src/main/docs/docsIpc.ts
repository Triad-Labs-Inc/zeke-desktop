import {
  AccountId,
  Doc,
  DocBlockId,
  DocAgentRunDetail,
  DocAgentRunList,
  DocComment,
  DocCommentList,
  DocCommentReply,
  DocCommentRequestAnchor,
  DocDetails,
  DocFolder,
  DocRole,
  DocShareTarget,
  DocsView,
  type DocsViewEncoded,
  DocVersionDetail,
  DocVersionList,
  PlacedItem,
  WorkspaceId,
  WorkspacePublicDocLinks,
} from "@zeke/shared";
import { docCommentTargetProblem } from "@zeke/shared/docRules";
import {
  isDocBoardCursor,
  isDocCellsCursor,
  isDocCursorPosition,
  isDocSlidesCursor,
} from "@zeke/shared/docSyncProtocol";
import { Effect, Option, Schema } from "effect";
import type {
  DocAgentRunDetailEncoded,
  DocAgentRunListEncoded,
  DocCommentEncoded,
  DocCommentListEncoded,
  DocCommentReplyEncoded,
  DocDetailsEncoded,
  DocEncoded,
  DocFolderEncoded,
  DocOpenAnswer,
  DocsAnswer,
  DocShareSlackPerson,
  DocVersionDetailEncoded,
  DocVersionListEncoded,
  SavedDocCopy,
  WorkspacePublicDocLinksEncoded,
} from "../../docsIpc.ts";
import { creatableDocKinds } from "../../desktopDocKinds.ts";
import { IpcChannel } from "../../ipc.ts";
import { Docs } from "./Docs.ts";
import { DocSync } from "./DocSync.ts";

/**
 * The main process's answers to the window's doc calls, without Electron:
 * `index.ts` registers each with `ipcMain.handle` (for the app's own page
 * only, `answerWindowCalls`), and the window's edits with `ipcMain.on`
 * (`answerWindowSends`, never `sendSync`, so typing never waits on main);
 * tests call them directly. The window is not trusted: its arguments are
 * decoded here, once, and a bad one changes nothing.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeDocsView = Schema.encodeSync(DocsView);
const encodeDoc = Schema.encodeSync(Doc);
const encodeFolder = Schema.encodeSync(DocFolder);
const encodeDetails = Schema.encodeSync(DocDetails);
const encodeComment = Schema.encodeSync(DocComment);
const encodeCommentList = Schema.encodeSync(DocCommentList);
const encodeCommentReply = Schema.encodeSync(DocCommentReply);
const encodeAgentRunList = Schema.encodeSync(DocAgentRunList);
const encodeAgentRunDetail = Schema.encodeSync(DocAgentRunDetail);
const encodeVersionList = Schema.encodeSync(DocVersionList);
const encodeVersionDetail = Schema.encodeSync(DocVersionDetail);
const encodePublicLinks = Schema.encodeSync(WorkspacePublicDocLinks);

export const Uuid = Schema.String.check(Schema.isUUID());
/** The fields of every call about one workspace; `spaces/spacesIpc.ts` shares them. */
export const Workspace = { accountId: AccountId, workspaceId: WorkspaceId };
export const decodeWorkspace = Schema.decodeUnknownOption(Schema.Struct(Workspace));
const decodeDocCall = Schema.decodeUnknownOption(Schema.Struct({ ...Workspace, docId: Uuid }));
const decodeDetailsCall = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, docId: Uuid, channelMembers: Schema.optionalKey(Schema.Boolean) }),
);
export const decodeSpaceCall = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, spaceId: Uuid }),
);
/** A new document in a Space: a prose doc when `kind` is left out (older windows). */
const decodeCreateSpaceDoc = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace,
    spaceId: Uuid,
    kind: Schema.optionalKey(Schema.Literals(creatableDocKinds)),
    folderId: Schema.optionalKey(Schema.NullOr(Uuid)),
  }),
);
const decodeMoveToSpace = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace,
    docId: Uuid,
    spaceId: Uuid,
    folderId: Schema.optionalKey(Schema.NullOr(Uuid)),
  }),
);
/** What an item is put right after, or `null` for the top (`spaces/spacesIpc.ts` shares it). */
export const After = Schema.NullOr(Schema.Struct({ kind: PlacedItem.fields.kind, id: Uuid }));
const decodeArrangeDoc = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace,
    docId: Uuid,
    after: After,
    place: Schema.Struct({ spaceId: Schema.NullOr(Uuid), folderId: Schema.NullOr(Uuid) }),
  }),
);
const decodeSetSpaceFolder = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, docId: Uuid, folderId: Schema.NullOr(Uuid), spaceId: Uuid }),
);
const decodeArrangeFolder = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, folderId: Uuid, after: After }),
);
const decodeShareSlackSearch = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, query: Schema.String.check(Schema.isMaxLength(100)) }),
);
const decodeCreate = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace,
    request: Schema.Struct({
      title: Schema.optionalKey(Schema.String),
      folderId: Schema.optionalKey(Schema.NullOr(Uuid)),
      kind: Schema.optionalKey(Schema.Literals(creatableDocKinds)),
    }),
  }),
);
const decodeTitled = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, docId: Uuid, title: Schema.String }),
);
const decodeMove = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, docId: Uuid, folderId: Schema.NullOr(Uuid) }),
);
const decodeFolderName = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, name: Schema.String }),
);
const decodeFolderCall = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, folderId: Uuid }),
);
const decodeFolderRename = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, folderId: Uuid, name: Schema.String }),
);
const decodeShare = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, docId: Uuid, target: DocShareTarget, role: DocRole }),
);
const decodePublicLink = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, docId: Uuid, enabled: Schema.Boolean }),
);
const decodeUnshare = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, docId: Uuid, target: DocShareTarget }),
);
const MentionedUserIds = Schema.Array(Schema.String.check(Schema.isMaxLength(100))).check(
  Schema.isMaxLength(200),
);
/** Sizes are checked loosely here; `Docs` and the server apply the real limits. */
const CommentText = Schema.String.check(Schema.isMaxLength(20_000));
const decodeNewComment = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace,
    docId: Uuid,
    // Text or a deck's place (`anchor`) or a whole block (`targetBlockId`,
    // an image), never both.
    input: Schema.Struct({
      body: CommentText,
      quote: CommentText,
      anchor: Schema.NullOr(DocCommentRequestAnchor),
      targetBlockId: Schema.optionalKey(Schema.NullOr(DocBlockId)),
      mentionedUserIds: MentionedUserIds,
    }).check(
      Schema.makeFilter((input) =>
        docCommentTargetProblem(input) === undefined ? undefined : "Text or a block, never both.",
      ),
    ),
  }),
);
const decodeNewReply = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace,
    docId: Uuid,
    commentId: Uuid,
    input: Schema.Struct({ body: CommentText, mentionedUserIds: MentionedUserIds }),
  }),
);
const decodeResolve = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, docId: Uuid, commentId: Uuid, resolved: Schema.Boolean }),
);
const decodeAgentRunCall = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, docId: Uuid, runId: Uuid }),
);
const decodeVersionCall = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, docId: Uuid, versionId: Uuid }),
);
const decodeWorkspaceSwitch = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, enabled: Schema.Boolean }),
);
const decodeSession = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Uuid }));
/** One edit of the window: raw Yjs bytes, structured-cloned as a `Uint8Array`. */
const decodeDocUpdate = Schema.decodeUnknownOption(
  Schema.Struct({ sessionId: Uuid, update: Schema.Uint8Array }),
);

/** A cursor position: short base64, as a frame may carry it; the room checks it again. */
const CursorPosition = Schema.String.check(
  Schema.makeFilter((value: string) => isDocCursorPosition(value)),
);
/** The window's place in the doc (`DocLocalPlace`): a caret or selection, its cells, slide or place on a board, or none. */
const LocalPlace = Schema.NullOr(
  Schema.Union([
    Schema.Struct({ kind: Schema.Literal("text"), anchor: CursorPosition, head: CursorPosition }),
    Schema.Struct({
      kind: Schema.Literal("cells"),
      cells: Schema.Unknown.pipe(Schema.refine(isDocCellsCursor)),
    }),
    Schema.Struct({
      kind: Schema.Literal("slides"),
      slides: Schema.Unknown.pipe(Schema.refine(isDocSlidesCursor)),
    }),
    Schema.Struct({
      kind: Schema.Literal("board"),
      board: Schema.Unknown.pipe(Schema.refine(isDocBoardCursor)),
    }),
  ]),
);
const decodeDocCursor = Schema.decodeUnknownOption(
  Schema.Struct({ sessionId: Uuid, place: LocalPlace }),
);

/** What each doc channel answers the window. */
interface DocsIpcAnswers {
  readonly [IpcChannel.getDocs]: DocsViewEncoded;
  readonly [IpcChannel.refreshDocs]: DocsViewEncoded;
  readonly [IpcChannel.createDoc]: DocsAnswer<DocEncoded>;
  readonly [IpcChannel.createSpaceDoc]: DocsAnswer<DocEncoded>;
  readonly [IpcChannel.renameDoc]: DocsAnswer<DocEncoded>;
  readonly [IpcChannel.moveDoc]: DocsAnswer<DocEncoded>;
  readonly [IpcChannel.setDocSpaceFolder]: DocsAnswer<DocEncoded>;
  readonly [IpcChannel.arrangeDoc]: DocsAnswer<DocEncoded>;
  readonly [IpcChannel.deleteDoc]: DocsAnswer<null>;
  readonly [IpcChannel.createDocFolder]: DocsAnswer<DocFolderEncoded>;
  readonly [IpcChannel.renameDocFolder]: DocsAnswer<DocFolderEncoded>;
  readonly [IpcChannel.arrangeDocFolder]: DocsAnswer<DocFolderEncoded>;
  readonly [IpcChannel.deleteDocFolder]: DocsAnswer<null>;
  readonly [IpcChannel.getDocDetails]: DocsAnswer<DocDetailsEncoded>;
  readonly [IpcChannel.shareDoc]: DocsAnswer<DocDetailsEncoded>;
  readonly [IpcChannel.unshareDoc]: DocsAnswer<DocDetailsEncoded>;
  readonly [IpcChannel.makeDocPrivate]: DocsAnswer<DocDetailsEncoded>;
  readonly [IpcChannel.moveDocToSpace]: DocsAnswer<DocDetailsEncoded>;
  readonly [IpcChannel.setDocPublicLink]: DocsAnswer<DocDetailsEncoded>;
  readonly [IpcChannel.searchDocShareSlackPeople]: ReadonlyArray<DocShareSlackPerson>;
  readonly [IpcChannel.openDoc]: DocOpenAnswer;
  readonly [IpcChannel.closeDoc]: void;
  readonly [IpcChannel.saveUnsentDocCopy]: DocsAnswer<SavedDocCopy>;
  readonly [IpcChannel.discardUnsentDocUpdates]: DocsAnswer<null>;
  readonly [IpcChannel.listDocComments]: DocsAnswer<DocCommentListEncoded>;
  readonly [IpcChannel.createDocComment]: DocsAnswer<DocCommentEncoded>;
  readonly [IpcChannel.replyToDocComment]: DocsAnswer<DocCommentReplyEncoded>;
  readonly [IpcChannel.setDocCommentResolved]: DocsAnswer<DocCommentEncoded>;
  readonly [IpcChannel.listDocAgentRuns]: DocsAnswer<DocAgentRunListEncoded>;
  readonly [IpcChannel.getDocAgentRun]: DocsAnswer<DocAgentRunDetailEncoded>;
  readonly [IpcChannel.undoDocAgentRun]: DocsAnswer<DocAgentRunDetailEncoded>;
  readonly [IpcChannel.listDocVersions]: DocsAnswer<DocVersionListEncoded>;
  readonly [IpcChannel.getDocVersion]: DocsAnswer<DocVersionDetailEncoded>;
  readonly [IpcChannel.copyDocVersion]: DocsAnswer<DocEncoded>;
  readonly [IpcChannel.listWorkspacePublicDocLinks]: DocsAnswer<WorkspacePublicDocLinksEncoded>;
  readonly [IpcChannel.setWorkspacePublicDocLinks]: DocsAnswer<WorkspacePublicDocLinksEncoded>;
  readonly [IpcChannel.revokeWorkspacePublicDocLink]: DocsAnswer<WorkspacePublicDocLinksEncoded>;
  /** Sent without an answer (`ipcMain.on`). */
  readonly [IpcChannel.sendDocUpdate]: void;
  /** Sent without an answer (`ipcMain.on`). */
  readonly [IpcChannel.sendDocCursor]: void;
}

export type DocsIpcHandlers = {
  readonly [Channel in keyof DocsIpcAnswers]: (
    input: unknown,
  ) => Effect.Effect<DocsIpcAnswers[Channel]>;
};

/** The sentence for a call the window sent that is not valid. */
export const notValidSentence = "That didn't work. Try again.";

const notValid = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

/** The calm refusal every answer can be. */
interface Refusal {
  readonly status: "error";
  readonly message: string;
}

/** Answers `act` on a decoded call, or a calm refusal after saying it was not valid. */
const onValid = <I, A>(
  request: Option.Option<I>,
  what: string,
  act: (request: I) => Effect.Effect<A>,
): Effect.Effect<A | Refusal> =>
  Option.isSome(request)
    ? act(request.value)
    : notValid(what).pipe(Effect.as({ status: "error", message: notValidSentence } as const));

/** `answer` with its value encoded for IPC. */
const encoded =
  <A, B>(encode: (value: A) => B) =>
  (answer: DocsAnswer<A>): DocsAnswer<B> =>
    answer.status === "done" ? { status: "done", value: encode(answer.value) } : answer;

export const makeDocsIpcHandlers = Effect.gen(function* () {
  const docs = yield* Docs;
  const docSync = yield* DocSync;
  const view = Effect.map(docs.view, encodeDocsView);

  const handlers: DocsIpcHandlers = {
    [IpcChannel.getDocs]: () => view,
    [IpcChannel.refreshDocs]: (input) => {
      const request = decodeWorkspace(input);
      return (
        Option.isSome(request)
          ? docs.refresh(request.value.accountId, request.value.workspaceId)
          : notValid("a docs refresh")
      ).pipe(Effect.andThen(view));
    },
    [IpcChannel.createDoc]: (input) =>
      onValid(decodeCreate(input), "a doc to create", ({ accountId, workspaceId, request }) =>
        docs.createDoc(accountId, workspaceId, request).pipe(Effect.map(encoded(encodeDoc))),
      ),
    [IpcChannel.createSpaceDoc]: (input) =>
      onValid(
        decodeCreateSpaceDoc(input),
        "a doc to create",
        ({ accountId, workspaceId, spaceId, kind, folderId }) =>
          docs
            .createSpaceDoc(accountId, workspaceId, spaceId, kind ?? "doc", folderId ?? null)
            .pipe(Effect.map(encoded(encodeDoc))),
      ),
    [IpcChannel.renameDoc]: (input) =>
      onValid(decodeTitled(input), "a doc to rename", ({ accountId, workspaceId, docId, title }) =>
        docs.renameDoc(accountId, workspaceId, docId, title).pipe(Effect.map(encoded(encodeDoc))),
      ),
    [IpcChannel.moveDoc]: (input) =>
      onValid(decodeMove(input), "a doc to move", ({ accountId, workspaceId, docId, folderId }) =>
        docs.moveDoc(accountId, workspaceId, docId, folderId).pipe(Effect.map(encoded(encodeDoc))),
      ),
    [IpcChannel.setDocSpaceFolder]: (input) =>
      onValid(
        decodeSetSpaceFolder(input),
        "a doc to move in its Space",
        ({ accountId, workspaceId, docId, folderId, spaceId }) =>
          docs
            .setDocSpaceFolder(accountId, workspaceId, docId, folderId, spaceId)
            .pipe(Effect.map(encoded(encodeDoc))),
      ),
    [IpcChannel.arrangeDoc]: (input) =>
      onValid(
        decodeArrangeDoc(input),
        "a doc to arrange",
        ({ accountId, workspaceId, docId, after, place }) =>
          docs
            .arrangeDoc(accountId, workspaceId, docId, after, place)
            .pipe(Effect.map(encoded(encodeDoc))),
      ),
    [IpcChannel.deleteDoc]: (input) =>
      onValid(decodeDocCall(input), "a doc to delete", ({ accountId, workspaceId, docId }) =>
        docs.deleteDoc(accountId, workspaceId, docId),
      ),
    [IpcChannel.createDocFolder]: (input) =>
      onValid(
        decodeFolderName(input),
        "a doc folder to create",
        ({ accountId, workspaceId, name }) =>
          docs.createFolder(accountId, workspaceId, name).pipe(Effect.map(encoded(encodeFolder))),
      ),
    [IpcChannel.renameDocFolder]: (input) =>
      onValid(
        decodeFolderRename(input),
        "a doc folder to rename",
        ({ accountId, workspaceId, folderId, name }) =>
          docs
            .renameFolder(accountId, workspaceId, folderId, name)
            .pipe(Effect.map(encoded(encodeFolder))),
      ),
    [IpcChannel.arrangeDocFolder]: (input) =>
      onValid(
        decodeArrangeFolder(input),
        "a doc folder to arrange",
        ({ accountId, workspaceId, folderId, after }) =>
          docs
            .arrangeFolder(accountId, workspaceId, folderId, after)
            .pipe(Effect.map(encoded(encodeFolder))),
      ),
    [IpcChannel.deleteDocFolder]: (input) =>
      onValid(
        decodeFolderCall(input),
        "a doc folder to delete",
        ({ accountId, workspaceId, folderId }) =>
          docs.deleteFolder(accountId, workspaceId, folderId),
      ),
    [IpcChannel.getDocDetails]: (input) =>
      onValid(
        decodeDetailsCall(input),
        "a doc to read",
        ({ accountId, workspaceId, docId, channelMembers }) =>
          docs
            .getDocDetails(accountId, workspaceId, docId, {
              channelMembers: channelMembers === true,
            })
            .pipe(Effect.map(encoded(encodeDetails))),
      ),
    [IpcChannel.shareDoc]: (input) =>
      onValid(
        decodeShare(input),
        "a doc to share",
        ({ accountId, workspaceId, docId, target, role }) =>
          docs
            .shareDoc(accountId, workspaceId, docId, target, role)
            .pipe(Effect.map(encoded(encodeDetails))),
      ),
    [IpcChannel.unshareDoc]: (input) =>
      onValid(
        decodeUnshare(input),
        "a doc to unshare",
        ({ accountId, workspaceId, docId, target }) =>
          docs
            .unshareDoc(accountId, workspaceId, docId, target)
            .pipe(Effect.map(encoded(encodeDetails))),
      ),
    [IpcChannel.makeDocPrivate]: (input) =>
      onValid(
        decodeDocCall(input),
        "a doc to move to Private",
        ({ accountId, workspaceId, docId }) =>
          docs
            .makeDocPrivate(accountId, workspaceId, docId)
            .pipe(Effect.map(encoded(encodeDetails))),
      ),
    [IpcChannel.moveDocToSpace]: (input) =>
      onValid(
        decodeMoveToSpace(input),
        "a doc to move to a Space",
        ({ accountId, workspaceId, docId, spaceId, folderId }) =>
          docs
            .moveDocToSpace(accountId, workspaceId, docId, spaceId, folderId ?? null)
            .pipe(Effect.map(encoded(encodeDetails))),
      ),
    [IpcChannel.setDocPublicLink]: (input) =>
      onValid(
        decodePublicLink(input),
        "a doc's public link to change",
        ({ accountId, workspaceId, docId, enabled }) =>
          docs
            .setDocPublicLink(accountId, workspaceId, docId, enabled)
            .pipe(Effect.map(encoded(encodeDetails))),
      ),
    [IpcChannel.searchDocShareSlackPeople]: (input) => {
      const request = decodeShareSlackSearch(input);
      return Option.isSome(request)
        ? docs.searchShareSlackPeople(
            request.value.accountId,
            request.value.workspaceId,
            request.value.query,
          )
        : Effect.succeed([]);
    },
    [IpcChannel.openDoc]: (input) =>
      onValid(decodeDocCall(input), "a doc to open", ({ accountId, workspaceId, docId }) =>
        docSync.openDoc(accountId, workspaceId, docId),
      ),
    [IpcChannel.closeDoc]: (input) => {
      const request = decodeSession(input);
      return Option.isSome(request)
        ? docSync.closeDoc(request.value.sessionId)
        : notValid("a doc to close");
    },
    [IpcChannel.saveUnsentDocCopy]: (input) =>
      onValid(
        decodeTitled(input),
        "a doc's unsent edits to save",
        ({ accountId, workspaceId, docId, title }) =>
          docs
            .saveUnsentDocCopy(accountId, workspaceId, docId, title)
            .pipe(Effect.map(encoded((saved) => ({ ...saved, doc: encodeDoc(saved.doc) })))),
      ),
    [IpcChannel.discardUnsentDocUpdates]: (input) =>
      onValid(
        decodeDocCall(input),
        "a doc's unsent edits to discard",
        ({ accountId, workspaceId, docId }) =>
          docs.discardUnsentDocUpdates(accountId, workspaceId, docId),
      ),
    [IpcChannel.listDocComments]: (input) =>
      onValid(
        decodeDocCall(input),
        "a doc's comments to read",
        ({ accountId, workspaceId, docId }) =>
          docs
            .listComments(accountId, workspaceId, docId)
            .pipe(Effect.map(encoded(encodeCommentList))),
      ),
    [IpcChannel.createDocComment]: (input) =>
      onValid(
        decodeNewComment(input),
        "a doc comment to make",
        ({ accountId, workspaceId, docId, input: comment }) =>
          docs
            .createComment(accountId, workspaceId, docId, comment)
            .pipe(Effect.map(encoded(encodeComment))),
      ),
    [IpcChannel.replyToDocComment]: (input) =>
      onValid(
        decodeNewReply(input),
        "a doc comment reply",
        ({ accountId, workspaceId, docId, commentId, input: reply }) =>
          docs
            .replyToComment(accountId, workspaceId, docId, commentId, reply)
            .pipe(Effect.map(encoded(encodeCommentReply))),
      ),
    [IpcChannel.setDocCommentResolved]: (input) =>
      onValid(
        decodeResolve(input),
        "a doc comment to resolve",
        ({ accountId, workspaceId, docId, commentId, resolved }) =>
          docs
            .setCommentResolved(accountId, workspaceId, docId, commentId, resolved)
            .pipe(Effect.map(encoded(encodeComment))),
      ),
    [IpcChannel.listDocAgentRuns]: (input) =>
      onValid(
        decodeDocCall(input),
        "what agents changed in a doc",
        ({ accountId, workspaceId, docId }) =>
          docs
            .listAgentRuns(accountId, workspaceId, docId)
            .pipe(Effect.map(encoded(encodeAgentRunList))),
      ),
    [IpcChannel.getDocAgentRun]: (input) =>
      onValid(
        decodeAgentRunCall(input),
        "an agent's changes to read",
        ({ accountId, workspaceId, docId, runId }) =>
          docs
            .getAgentRun(accountId, workspaceId, docId, runId)
            .pipe(Effect.map(encoded(encodeAgentRunDetail))),
      ),
    [IpcChannel.undoDocAgentRun]: (input) =>
      onValid(
        decodeAgentRunCall(input),
        "an agent's changes to undo",
        ({ accountId, workspaceId, docId, runId }) =>
          docs
            .undoAgentRun(accountId, workspaceId, docId, runId)
            .pipe(Effect.map(encoded(encodeAgentRunDetail))),
      ),
    [IpcChannel.listDocVersions]: (input) =>
      onValid(
        decodeDocCall(input),
        "a doc's versions to read",
        ({ accountId, workspaceId, docId }) =>
          docs
            .listVersions(accountId, workspaceId, docId)
            .pipe(Effect.map(encoded(encodeVersionList))),
      ),
    [IpcChannel.getDocVersion]: (input) =>
      onValid(
        decodeVersionCall(input),
        "a doc version to read",
        ({ accountId, workspaceId, docId, versionId }) =>
          docs
            .getVersion(accountId, workspaceId, docId, versionId)
            .pipe(Effect.map(encoded(encodeVersionDetail))),
      ),
    [IpcChannel.copyDocVersion]: (input) =>
      onValid(
        decodeVersionCall(input),
        "a doc version to open as a new doc",
        ({ accountId, workspaceId, docId, versionId }) =>
          docs
            .copyVersion(accountId, workspaceId, docId, versionId)
            .pipe(Effect.map(encoded(encodeDoc))),
      ),
    [IpcChannel.listWorkspacePublicDocLinks]: (input) =>
      onValid(
        decodeWorkspace(input),
        "a workspace's public doc links to read",
        ({ accountId, workspaceId }) =>
          docs
            .listWorkspacePublicLinks(accountId, workspaceId)
            .pipe(Effect.map(encoded(encodePublicLinks))),
      ),
    [IpcChannel.setWorkspacePublicDocLinks]: (input) =>
      onValid(
        decodeWorkspaceSwitch(input),
        "a workspace's public doc links to change",
        ({ accountId, workspaceId, enabled }) =>
          docs
            .setWorkspacePublicLinks(accountId, workspaceId, enabled)
            .pipe(Effect.map(encoded(encodePublicLinks))),
      ),
    [IpcChannel.revokeWorkspacePublicDocLink]: (input) =>
      onValid(
        decodeDocCall(input),
        "a doc's public link to turn off",
        ({ accountId, workspaceId, docId }) =>
          docs
            .revokeWorkspacePublicLink(accountId, workspaceId, docId)
            .pipe(Effect.map(encoded(encodePublicLinks))),
      ),
    // Queued at once; `DocSync` checks the bytes' size and content.
    [IpcChannel.sendDocUpdate]: (input) => {
      const request = decodeDocUpdate(input);
      return Option.isSome(request)
        ? docSync.applyLocalUpdate(request.value.sessionId, request.value.update)
        : notValid("a doc edit");
    },
    // Never stored; the room checks the positions' shape again.
    [IpcChannel.sendDocCursor]: (input) => {
      const request = decodeDocCursor(input);
      return Option.isSome(request)
        ? docSync.sendCursor(request.value.sessionId, request.value.place)
        : notValid("a doc cursor");
    },
  };

  return handlers;
});

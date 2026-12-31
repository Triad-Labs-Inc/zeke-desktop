import {
  type ArrangedFor,
  arrangeDocFolder,
  type ChannelAccess,
  createDoc,
  createDocComment,
  createDocFolder,
  type Database,
  type DeletedDoc,
  type DocAccess,
  type DocAgentCallOpened,
  type DocAgentCallRecord,
  type DocAgentPerson,
  type DocAgentRunDetailRow,
  type DocAgentRunRow,
  type DocAgentUndoInput,
  type DocAgentWorkSettled,
  type DocCommentCreated,
  type DocCommentReplied,
  type DocCommentRow,
  type DocCommentWritten,
  type DocDetails,
  type DocFormatRaised,
  type DocFolder,
  type DocList,
  type DocMadePrivate,
  type DocPublicLinkChanged,
  type DocRoleOnDoc,
  type DocRolesOnDoc,
  type DocRolesRead,
  type DocRolesWithSpace,
  type DocShared,
  type DocSharedEvent,
  type DocShareTarget,
  type DocSharingChanged,
  type PlacedRef,
  type PublicDoc,
  type PublicDocBlockRow,
  type DocSummary,
  type DocVersionDetailRow,
  type DocVersionSummaryRow,
  deleteDoc,
  deleteDocFolder,
  dropDocAgentCalls,
  findDocAccess,
  findDocAccessForUser,
  getDoc,
  getDocAgentRun,
  getDocVersion,
  listDocIdsForWorkspaceMember,
  listDocIdsSharedWithChannel,
  listDocAgentRuns,
  listDocComments,
  listDocVersions,
  listDocs,
  listWorkspacePublicDocLinks,
  makeDocPrivate,
  moveDocToFolder,
  openDocAgentCall,
  postDocCard,
  raiseDocFormat,
  readDocAgentCall,
  readDocAgentPeople,
  readDocAgentUndo,
  readDocRolesForUsers,
  readDocRolesOfUser,
  readDocRolesOnDocs,
  readPublicDocBlocksByToken,
  readPublicDocByToken,
  readWhiteboardCards,
  type RenamedDoc,
  renameDoc,
  renameDocFolder,
  replyToDocComment,
  revokeWorkspacePublicDocLink,
  type SentMessage,
  setDocCommentResolved,
  setDocPublicLink,
  setWorkspacePublicDocLinks,
  settleDocAgentWork,
  shareDoc,
  unshareDoc,
  type WhiteboardCardDetails,
  type WhiteboardCardQuery,
  type WorkspaceMember,
  type WorkspacePublicDocLinkRevoked,
  type WorkspacePublicDocLinksRead,
  type WorkspacePublicDocLinksSet,
} from "@zeke/db";
import {
  DocActionNotAllowed,
  DocAgentChangeTooLarge,
  DocAgentRunNotFound,
  DocCommentNotFound,
  DocFolderNotFound,
  type DocKind,
  DocNotFound,
  DocPlaceChanged,
  type DocRole,
  DocVersionNotFound,
  InvalidWorkspaceRequest,
  PublicDocLinkNotFound,
  PublicDocLinksDisabled,
  type WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  type WorkspacesUnavailable,
} from "@zeke/shared/Server";
import {
  docCommentBodyMaxLength,
  docCommentQuoteMaxLength,
  docFolderNameMaxLength,
  docMaxCommentsPerDoc,
  docTitleMaxLength,
  publicDocPath,
} from "@zeke/shared/docRules";
import { Context, Data, Effect } from "effect";
import type { SignedInUser } from "./Auth.ts";
import {
  databaseFailures,
  memberFailures,
  runOn,
  workspaceActionNotAllowed,
  workspacesUnavailable,
  writeFailures,
} from "./Workspaces.ts";

/**
 * The one answer for a doc the person may not see: one that does not
 * exist, an id that is not a uuid, a doc of another workspace, and a
 * Private doc of someone else, owners' and admins' of the workspace
 * included. Every such answer is this value, so the bodies are identical
 * byte for byte.
 */
export const docNotFound = new DocNotFound({
  message: "This doc does not exist, or you cannot see it.",
});

/**
 * The answers of the workspace's public link settings (listing, the
 * switch, turning one link off): an owner or admin acting on their own
 * workspace, so a missing member is not found and any other role is not
 * allowed, as for every workspace setting.
 */
const publicLinkSettingsFailures = writeFailures;

/** The same rule for folders: another person's folder is one that does not exist. */
export const docFolderNotFound = new DocFolderNotFound({
  message: "This folder does not exist.",
});

/** The one answer for an item, or the one to put it after, that is not in the place named. */
export const docPlaceChanged = new DocPlaceChanged({
  message: "This changed in the meantime. Try again.",
});

export const docActionNotAllowed = new DocActionNotAllowed({
  message: "Your access to this doc does not allow this.",
});

const invalidTitle = new InvalidWorkspaceRequest({
  message: `A doc title can be at most ${docTitleMaxLength} characters, with no NUL character.`,
});

/** A folder name, a person's own or a Space's, that cannot be stored. */
export const invalidFolderName = new InvalidWorkspaceRequest({
  message: `A folder name must have 1 to ${docFolderNameMaxLength} characters, with no NUL character.`,
});

const invalidShareTarget = new InvalidWorkspaceRequest({
  message: "This doc cannot be shared with this person or channel.",
});

const invalidCommentBody = new InvalidWorkspaceRequest({
  message: `A comment must have 1 to ${docCommentBodyMaxLength} characters, with no NUL character.`,
});

const commentLimitReached = new InvalidWorkspaceRequest({
  message: `This doc already has ${docMaxCommentsPerDoc} comments, the most a doc can have.`,
});

const invalidCommentQuote = new InvalidWorkspaceRequest({
  message: `A comment's quote can be at most ${docCommentQuoteMaxLength} characters, with no NUL character.`,
});

const invalidCommentTarget = new InvalidWorkspaceRequest({
  message: "A comment marks text or stands on one block by its id, never both.",
});

/** The one answer for a comment that is not on this doc. */
export const docCommentNotFound = new DocCommentNotFound({
  message: "This comment does not exist.",
});

/** The one answer for a version that is not on this doc. */
export const docVersionNotFound = new DocVersionNotFound({
  message: "This version does not exist.",
});

/** The one answer for an agent's run that is not on this doc, or no longer kept. */
export const docAgentRunNotFound = new DocAgentRunNotFound({
  message: "This change does not exist, or is no longer kept.",
});

const agentRunFull = new DocAgentChangeTooLarge({
  message: "This turn changed as much of the doc as can be undone at once.",
});

const agentCallIdTaken = new InvalidWorkspaceRequest({ message: "Use another call id." });

const agentRunNotFound = { DocAgentRunNotFound: () => Effect.fail(docAgentRunNotFound) };

/** The answer for turning a link on while the workspace has public links off. */
export const publicDocLinksDisabled = new PublicDocLinksDisabled({
  message: "Public links are turned off for this workspace.",
});

/**
 * The one answer for a doc with no public link, whether it has none, is
 * Private, or does not exist, so an owner or admin learns no doc exists.
 */
export const publicDocLinkNotFound = new PublicDocLinkNotFound({
  message: "This doc has no public link.",
});

const linksDisabled = { PublicDocLinksDisabled: () => Effect.fail(publicDocLinksDisabled) };

/** The doc check's refusal, whenever an operation reads it again. */
const noDocAccess = { NoDocAccess: () => Effect.fail(docNotFound) };

/** A role on the doc that does not allow the write. */
const roleNotAllowed = { DocRoleNotAllowed: () => Effect.fail(docActionNotAllowed) };

/** A doc that cannot take a change of who has it: answered as a refused action too. */
const notShareable = { DocNotShareable: () => Effect.fail(docActionNotAllowed) };

const placeChanged = { DocPlaceChanged: () => Effect.fail(docPlaceChanged) };

const folderNotFound = () => Effect.fail(docFolderNotFound);

const commentNotFound = { DocCommentNotFound: () => Effect.fail(docCommentNotFound) };

type Unavailable = WorkspaceNotFound | WorkspacesUnavailable;

/**
 * A doc card the channel refused (`postDocCard`): its author is not in it,
 * it is archived, or a one-to-one's other person left. Never answered to
 * anyone: the share route logs it and goes on.
 */
class CardNotPosted extends Data.TaggedError("CardNotPosted") {}

const cardNotPosted = () => Effect.fail(new CardNotPosted());

/**
 * The most docs one write tells the doc rooms about for one person: their
 * most recently edited. The rooms' check deadline closes the rest
 * (`docCheckDeadlineSeconds`), and each room told is one more call the
 * request's background work makes.
 */
export const docRoomsToldPerPerson = 200;

/**
 * Docs and doc folders. The routes in `docRoutes.ts` use this service
 * after `Workspaces.memberOf`; `Server.ts` picks the implementation, and
 * tests provide their own.
 *
 * {@link Docs.accessOf} is the doc check on the server: every route that
 * names one doc gets its `DocAccess` from it, except deleting, which an
 * owner or admin may do on a Shared doc they have no role on, and which
 * checks the member itself. The rules are at the top of
 * `packages/db/src/docs.ts`.
 */
export class Docs extends Context.Service<
  Docs,
  {
    /**
     * Checks that the signed-in person is an active member of `rawWorkspaceId`
     * and may open `rawDocId`, in a single database query. Fails with
     * `WorkspaceNotFound` before `DocNotFound`, matching `Workspaces.memberOf`
     * followed by `Docs.accessOf`. A doc of a kind not in `kinds`, the
     * kinds the request's client can open, is `DocNotFound`.
     */
    readonly accessForUser: (
      user: SignedInUser,
      rawWorkspaceId: string,
      rawDocId: string,
      kinds: ReadonlyArray<DocKind>,
    ) => Effect.Effect<
      { readonly member: WorkspaceMember; readonly access: DocAccess },
      DocNotFound | Unavailable
    >;

    /**
     * Checks that the member may open the doc `rawDocId` names, the id
     * exactly as the request path gave it. Fails with `DocNotFound` for
     * every doc they may not see, and for a doc of a kind not in `kinds`.
     */
    readonly accessOf: (
      member: WorkspaceMember,
      rawDocId: string,
      kinds: ReadonlyArray<DocKind>,
    ) => Effect.Effect<DocAccess, DocNotFound | Unavailable>;

    /**
     * What each of a whiteboard's cards shows the member, in the order
     * asked; `null`, for every reason alike, when it shows them nothing.
     */
    readonly whiteboardCards: (
      member: WorkspaceMember,
      cards: ReadonlyArray<WhiteboardCardQuery>,
    ) => Effect.Effect<ReadonlyArray<WhiteboardCardDetails | null>, Unavailable>;

    /** The member's docs of `kinds`, and their own folders. */
    readonly list: (
      member: WorkspaceMember,
      kinds: ReadonlyArray<DocKind>,
    ) => Effect.Effect<DocList, WorkspacesUnavailable>;

    /**
     * Creates a Private doc of the member's own, optionally in one of their
     * folders, at stored format `formatVersion` (its kind's first when left out).
     */
    readonly create: (
      member: WorkspaceMember,
      input: {
        readonly title?: string;
        readonly folderId?: string | null;
        readonly kind?: DocKind;
        readonly formatVersion?: number;
      },
    ) => Effect.Effect<DocSummary, InvalidWorkspaceRequest | DocFolderNotFound | Unavailable>;

    /** The doc with its owner and access list. */
    readonly get: (
      access: DocAccess,
      options?: { readonly includeChannelMembers?: boolean },
    ) => Effect.Effect<DocDetails, DocNotFound | Unavailable>;

    /** Renames the doc; its owner and editors only. */
    readonly rename: (
      access: DocAccess,
      title: string,
    ) => Effect.Effect<
      RenamedDoc,
      InvalidWorkspaceRequest | DocActionNotAllowed | DocNotFound | Unavailable
    >;

    /**
     * Raises the doc's stored format to at least `version`; its owner and
     * editors only. For a version opened as a new doc, whose text keeps
     * the format it was saved in.
     */
    readonly raiseFormat: (
      access: DocAccess,
      version: number,
    ) => Effect.Effect<DocFormatRaised, DocActionNotAllowed | DocNotFound | Unavailable>;

    /** Moves the doc into one of its owner's folders, or out with `null`; its owner only. */
    readonly move: (
      access: DocAccess,
      folderId: string | null,
    ) => Effect.Effect<
      DocSummary,
      DocFolderNotFound | DocActionNotAllowed | DocNotFound | Unavailable
    >;

    /**
     * Deletes the doc `rawDocId` names: its owner may, and an owner or
     * admin of the workspace may when it is Shared. A Private doc of
     * someone else is `DocNotFound`, and so is a doc of a kind not in `kinds`.
     */
    readonly delete: (
      member: WorkspaceMember,
      rawDocId: string,
      kinds: ReadonlyArray<DocKind>,
    ) => Effect.Effect<DeletedDoc, WorkspaceActionNotAllowed | DocNotFound | Unavailable>;

    /**
     * Adds an entry to the doc's access list, or changes its role; its
     * owner only. `added` says whether the entry is new.
     */
    readonly share: (
      access: DocAccess,
      input: { readonly target: DocShareTarget; readonly role: DocRole },
    ) => Effect.Effect<
      DocShared,
      InvalidWorkspaceRequest | DocActionNotAllowed | DocNotFound | Unavailable
    >;

    /**
     * Removes every entry from the doc's access list, so it is Private, and
     * turns its public link off; its owner only.
     */
    readonly makePrivate: (
      access: DocAccess,
    ) => Effect.Effect<DocMadePrivate, DocActionNotAllowed | DocNotFound | Unavailable>;

    /** Turns the doc's public link on or off; its owner and editors only. */
    readonly setPublicLink: (
      access: DocAccess,
      enabled: boolean,
    ) => Effect.Effect<
      DocPublicLinkChanged,
      DocActionNotAllowed | DocNotFound | PublicDocLinksDisabled | Unavailable
    >;

    /**
     * The workspace's public links switch and every doc with a link on, by
     * title; owners and admins only.
     */
    readonly listPublicLinks: (
      member: WorkspaceMember,
    ) => Effect.Effect<WorkspacePublicDocLinksRead, WorkspaceActionNotAllowed | Unavailable>;

    /**
     * Turns public links on or off for the workspace; off turns every
     * link off. Owners and admins only.
     */
    readonly setPublicLinksEnabled: (
      member: WorkspaceMember,
      enabled: boolean,
    ) => Effect.Effect<WorkspacePublicDocLinksSet, WorkspaceActionNotAllowed | Unavailable>;

    /**
     * Turns one doc's public link off without the doc check; owners and
     * admins only. {@link PublicDocLinkNotFound} for every doc without one.
     */
    readonly revokePublicLink: (
      member: WorkspaceMember,
      rawDocId: string,
    ) => Effect.Effect<
      WorkspacePublicDocLinkRevoked,
      PublicDocLinkNotFound | WorkspaceActionNotAllowed | Unavailable
    >;

    /**
     * The doc whose public link `token` is, as its public page shows it,
     * or `null` for every token of no link. Needs no sign-in: the token is
     * the capability.
     */
    readonly readPublic: (token: string) => Effect.Effect<PublicDoc | null, WorkspacesUnavailable>;

    /** The readable copy of the doc whose public link `token` is, for its public page. */
    readonly readPublicBlocks: (
      token: string,
    ) => Effect.Effect<ReadonlyArray<PublicDocBlockRow>, WorkspacesUnavailable>;

    /** The whole address of the public page of `token`, on this server's public origin. */
    readonly publicDocUrl: (token: string) => string;

    /**
     * Posts the card of a doc just shared in the channel `access` names
     * (`postDocCard`). Fails with {@link CardNotPosted} for every refusal, which the
     * share route only logs: the share itself already committed.
     */
    readonly postCard: (
      access: ChannelAccess,
      event: DocSharedEvent,
    ) => Effect.Effect<SentMessage, CardNotPosted | WorkspacesUnavailable>;

    /** Removes an entry from the doc's access list; its owner only. */
    readonly unshare: (
      access: DocAccess,
      target: DocShareTarget,
    ) => Effect.Effect<DocSharingChanged, DocActionNotAllowed | DocNotFound | Unavailable>;

    /** Creates a folder of the member's own. */
    readonly createFolder: (
      member: WorkspaceMember,
      name: string,
    ) => Effect.Effect<DocFolder, InvalidWorkspaceRequest | Unavailable>;

    /** Renames one of the member's own folders. */
    readonly renameFolder: (
      member: WorkspaceMember,
      rawFolderId: string,
      name: string,
    ) => Effect.Effect<DocFolder, InvalidWorkspaceRequest | DocFolderNotFound | Unavailable>;

    /** Puts one of the member's own folders after another of their docs or folders, or on top. */
    readonly arrangeFolder: (
      member: WorkspaceMember,
      rawFolderId: string,
      after: PlacedRef | null,
    ) => Effect.Effect<
      { readonly folder: DocFolder } & ArrangedFor,
      DocPlaceChanged | DocFolderNotFound | Unavailable
    >;

    /** Deletes one of the member's own folders; answers the ids of the docs it moved out. */
    readonly deleteFolder: (
      member: WorkspaceMember,
      rawFolderId: string,
    ) => Effect.Effect<ReadonlyArray<string>, DocFolderNotFound | Unavailable>;

    /**
     * The roles `userIds` have on the doc `access` names now, and its Space
     * from the same read, for its room after a write to its access list
     * (`readDocRolesForUsers`).
     */
    readonly rolesOf: (
      access: DocAccess,
      userIds: ReadonlyArray<string>,
    ) => Effect.Effect<DocRolesWithSpace, WorkspacesUnavailable>;

    /**
     * The docs `userId` has in `member`'s workspace, at most
     * {@link docRoomsToldPerPerson}, most recently edited first: read
     * before a write that may take them away (`listDocIdsForWorkspaceMember`).
     */
    readonly docIdsOf: (
      member: WorkspaceMember,
      userId: string,
    ) => Effect.Effect<ReadonlyArray<string>, WorkspacesUnavailable>;

    /** The role `userId` has now on each of `docIds` (`readDocRolesOfUser`). */
    readonly rolesOnDocs: (
      scope: WorkspaceMember | ChannelAccess,
      userId: string,
      docIds: ReadonlyArray<string>,
    ) => Effect.Effect<DocRolesRead<DocRoleOnDoc>, WorkspacesUnavailable>;

    /**
     * The roles `userIds` have now on each of `docIds` (`readDocRolesOnDocs`),
     * for the documents' rooms after a Space write.
     */
    readonly rolesOfUsersOnDocs: (
      member: WorkspaceMember,
      userIds: ReadonlyArray<string>,
      docIds: ReadonlyArray<string>,
    ) => Effect.Effect<DocRolesRead<DocRolesOnDoc>, WorkspacesUnavailable>;

    /** The docs shared with the channel `access` names (`listDocIdsSharedWithChannel`). */
    readonly docIdsSharedWith: (
      access: ChannelAccess,
    ) => Effect.Effect<ReadonlyArray<string>, WorkspacesUnavailable>;
    /** The doc's comments with their replies; anyone with `comment` or `edit`, never a viewer. */
    readonly listComments: (
      access: DocAccess,
    ) => Effect.Effect<ReadonlyArray<DocCommentRow>, DocActionNotAllowed | Unavailable>;

    /**
     * Adds a comment; anyone with `comment` or `edit`. Answers who to tell
     * (never a viewer) and whose Inbox it reached.
     */
    readonly createComment: (
      access: DocAccess,
      input: {
        readonly body: string;
        readonly quote: string;
        readonly mentionedUserIds?: ReadonlyArray<string>;
        readonly targetBlockId?: string | null;
        readonly anchored?: boolean;
      },
    ) => Effect.Effect<
      DocCommentCreated,
      InvalidWorkspaceRequest | DocActionNotAllowed | DocNotFound | Unavailable
    >;

    /** Replies to one of the doc's comments; anyone with `comment` or `edit`. */
    readonly replyToComment: (
      access: DocAccess,
      rawCommentId: string,
      input: { readonly body: string; readonly mentionedUserIds?: ReadonlyArray<string> },
    ) => Effect.Effect<
      DocCommentReplied,
      InvalidWorkspaceRequest | DocCommentNotFound | DocActionNotAllowed | DocNotFound | Unavailable
    >;

    /** Resolves one of the doc's comments, or reopens it; anyone with `comment` or `edit`. */
    readonly setCommentResolved: (
      access: DocAccess,
      rawCommentId: string,
      resolved: boolean,
    ) => Effect.Effect<
      DocCommentWritten,
      DocCommentNotFound | DocActionNotAllowed | DocNotFound | Unavailable
    >;

    /** The doc's kept versions, newest first, without their state; editors only. */
    readonly listVersions: (
      access: DocAccess,
    ) => Effect.Effect<
      ReadonlyArray<DocVersionSummaryRow>,
      DocActionNotAllowed | WorkspacesUnavailable
    >;

    /** One kept version with its state; editors only. */
    readonly getVersion: (
      access: DocAccess,
      rawVersionId: string,
    ) => Effect.Effect<
      DocVersionDetailRow,
      DocVersionNotFound | DocActionNotAllowed | WorkspacesUnavailable
    >;

    /**
     * An agent's changes to a Space's prose doc or whiteboard
     * (`docAgentRuns.ts` in `@zeke/db`); every other doc is `DocNotFound`.
     * `openAgentCall` and `readAgentUndo` read again that the person may
     * edit it.
     */
    readonly openAgentCall: (
      access: DocAccess,
      input: Parameters<typeof openDocAgentCall>[1],
    ) => Effect.Effect<
      DocAgentCallOpened,
      | DocAgentChangeTooLarge
      | InvalidWorkspaceRequest
      | DocPlaceChanged
      | DocActionNotAllowed
      | DocNotFound
      | Unavailable
    >;
    readonly dropAgentCalls: (
      access: DocAccess,
      callIds: ReadonlyArray<string>,
      options?: Parameters<typeof dropDocAgentCalls>[2],
    ) => Effect.Effect<boolean, WorkspacesUnavailable>;
    /** What is on record of the person's own call. */
    readonly readAgentCall: (
      access: DocAccess,
      callId: string,
    ) => Effect.Effect<DocAgentCallRecord, DocNotFound | WorkspacesUnavailable>;
    readonly settleAgentWork: (
      access: DocAccess,
      done: Parameters<typeof settleDocAgentWork>[1],
      summarize: Parameters<typeof settleDocAgentWork>[2],
    ) => Effect.Effect<DocAgentWorkSettled, DocNotFound | WorkspacesUnavailable>;
    readonly agentPeople: (
      access: DocAccess,
      userIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<DocAgentPerson>, DocNotFound | WorkspacesUnavailable>;
    readonly listAgentRuns: (access: DocAccess) => Effect.Effect<
      {
        readonly runs: ReadonlyArray<DocAgentRunRow>;
        readonly lateCallIds: ReadonlyArray<string>;
      },
      DocNotFound | WorkspacesUnavailable
    >;
    readonly getAgentRun: (
      access: DocAccess,
      rawRunId: string,
    ) => Effect.Effect<
      DocAgentRunDetailRow,
      DocAgentRunNotFound | DocNotFound | WorkspacesUnavailable
    >;
    readonly readAgentUndo: (
      access: DocAccess,
      rawRunId: string,
    ) => Effect.Effect<
      DocAgentUndoInput,
      DocAgentRunNotFound | DocActionNotAllowed | DocNotFound | Unavailable
    >;
  }
>()("@zeke/server/Docs") {
  /**
   * For a server without a database. Every call answers 503 with the
   * workspaces' answer: every doc route asks `Workspaces.memberOf` first,
   * which already answers that on such a server.
   */
  static readonly unavailable = Docs.of({
    accessForUser: () => Effect.fail(workspacesUnavailable),
    accessOf: () => Effect.fail(workspacesUnavailable),
    whiteboardCards: () => Effect.fail(workspacesUnavailable),
    list: () => Effect.fail(workspacesUnavailable),
    create: () => Effect.fail(workspacesUnavailable),
    get: () => Effect.fail(workspacesUnavailable),
    rename: () => Effect.fail(workspacesUnavailable),
    raiseFormat: () => Effect.fail(workspacesUnavailable),
    move: () => Effect.fail(workspacesUnavailable),
    delete: () => Effect.fail(workspacesUnavailable),
    share: () => Effect.fail(workspacesUnavailable),
    makePrivate: () => Effect.fail(workspacesUnavailable),
    setPublicLink: () => Effect.fail(workspacesUnavailable),
    listPublicLinks: () => Effect.fail(workspacesUnavailable),
    setPublicLinksEnabled: () => Effect.fail(workspacesUnavailable),
    revokePublicLink: () => Effect.fail(workspacesUnavailable),
    readPublic: () => Effect.fail(workspacesUnavailable),
    readPublicBlocks: () => Effect.fail(workspacesUnavailable),
    publicDocUrl: publicDocPath,
    postCard: () => Effect.fail(workspacesUnavailable),
    unshare: () => Effect.fail(workspacesUnavailable),
    createFolder: () => Effect.fail(workspacesUnavailable),
    renameFolder: () => Effect.fail(workspacesUnavailable),
    arrangeFolder: () => Effect.fail(workspacesUnavailable),
    deleteFolder: () => Effect.fail(workspacesUnavailable),
    rolesOf: () => Effect.fail(workspacesUnavailable),
    docIdsOf: () => Effect.fail(workspacesUnavailable),
    rolesOnDocs: () => Effect.fail(workspacesUnavailable),
    rolesOfUsersOnDocs: () => Effect.fail(workspacesUnavailable),
    docIdsSharedWith: () => Effect.fail(workspacesUnavailable),
    listComments: () => Effect.fail(workspacesUnavailable),
    createComment: () => Effect.fail(workspacesUnavailable),
    replyToComment: () => Effect.fail(workspacesUnavailable),
    setCommentResolved: () => Effect.fail(workspacesUnavailable),
    listVersions: () => Effect.fail(workspacesUnavailable),
    getVersion: () => Effect.fail(workspacesUnavailable),
    openAgentCall: () => Effect.fail(workspacesUnavailable),
    dropAgentCalls: () => Effect.fail(workspacesUnavailable),
    readAgentCall: () => Effect.fail(workspacesUnavailable),
    settleAgentWork: () => Effect.fail(workspacesUnavailable),
    agentPeople: () => Effect.fail(workspacesUnavailable),
    listAgentRuns: () => Effect.fail(workspacesUnavailable),
    getAgentRun: () => Effect.fail(workspacesUnavailable),
    readAgentUndo: () => Effect.fail(workspacesUnavailable),
  });

  /**
   * For a server with a database, whose public links start with
   * `publicOrigin` (see `publicOrigin.ts`).
   */
  static readonly fromDatabase = (database: Database["Service"], publicOrigin: string) => {
    const run = runOn(database);

    return Docs.of({
      accessForUser: (user, rawWorkspaceId, rawDocId, kinds) =>
        run(
          findDocAccessForUser({
            workspaceId: rawWorkspaceId,
            userId: user.id,
            docId: rawDocId,
            kinds,
          }),
        ).pipe(Effect.catchTags({ ...memberFailures, ...noDocAccess })),

      accessOf: (member, rawDocId, kinds) =>
        run(findDocAccess(member, rawDocId, { kinds })).pipe(
          Effect.catchTags({ ...memberFailures, ...noDocAccess }),
        ),

      whiteboardCards: (member, cards) =>
        run(readWhiteboardCards(member, cards)).pipe(Effect.catchTags(memberFailures)),

      list: (member, kinds) =>
        run(listDocs(member, { kinds })).pipe(Effect.catchTags(databaseFailures)),

      create: (member, input) =>
        run(createDoc(member, input)).pipe(
          Effect.catchTags({
            ...memberFailures,
            DocTitleNotValid: () => Effect.fail(invalidTitle),
            DocFolderNotFound: folderNotFound,
          }),
        ),

      get: (access, options) =>
        run(getDoc(access, options)).pipe(
          Effect.catchTags({ ...databaseFailures, ...noDocAccess }),
        ),

      rename: (access, title) =>
        run(renameDoc(access, { title })).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noDocAccess,
            ...roleNotAllowed,
            DocTitleNotValid: () => Effect.fail(invalidTitle),
          }),
        ),

      raiseFormat: (access, version) =>
        run(raiseDocFormat(access, version)).pipe(
          Effect.catchTags({ ...memberFailures, ...noDocAccess, ...roleNotAllowed }),
        ),

      move: (access, folderId) =>
        run(moveDocToFolder(access, { folderId })).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noDocAccess,
            ...roleNotAllowed,
            ...notShareable,
            DocFolderNotFound: folderNotFound,
          }),
        ),

      delete: (member, rawDocId, kinds) =>
        run(deleteDoc(member, rawDocId, { kinds })).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noDocAccess,
            WorkspaceRoleNotAllowed: () => Effect.fail(workspaceActionNotAllowed),
          }),
        ),

      share: (access, input) =>
        run(shareDoc(access, input)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noDocAccess,
            ...roleNotAllowed,
            ...notShareable,
            DocShareTargetInvalid: () => Effect.fail(invalidShareTarget),
          }),
        ),

      makePrivate: (access) =>
        run(makeDocPrivate(access)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noDocAccess,
            ...roleNotAllowed,
          }),
        ),

      setPublicLink: (access, enabled) =>
        run(setDocPublicLink(access, enabled)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noDocAccess,
            ...roleNotAllowed,
            ...notShareable,
            ...linksDisabled,
          }),
        ),

      listPublicLinks: (member) =>
        run(listWorkspacePublicDocLinks(member)).pipe(Effect.catchTags(publicLinkSettingsFailures)),

      setPublicLinksEnabled: (member, enabled) =>
        run(setWorkspacePublicDocLinks(member, enabled)).pipe(
          Effect.catchTags(publicLinkSettingsFailures),
        ),

      revokePublicLink: (member, rawDocId) =>
        run(revokeWorkspacePublicDocLink(member, rawDocId)).pipe(
          Effect.catchTags({
            ...publicLinkSettingsFailures,
            PublicDocLinkNotFound: () => Effect.fail(publicDocLinkNotFound),
          }),
        ),

      readPublic: (token) =>
        run(readPublicDocByToken(token)).pipe(Effect.catchTags(databaseFailures)),

      readPublicBlocks: (token) =>
        run(readPublicDocBlocksByToken(token)).pipe(Effect.catchTags(databaseFailures)),

      publicDocUrl: (token) => `${publicOrigin}${publicDocPath(token)}`,

      postCard: (access, event) =>
        run(postDocCard(access, event)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            NotAWorkspaceMember: cardNotPosted,
            NoChannelAccess: cardNotPosted,
            ChannelArchived: cardNotPosted,
            WorkspaceRoleNotAllowed: cardNotPosted,
            ConversationPersonGone: cardNotPosted,
          }),
        ),

      unshare: (access, target) =>
        run(unshareDoc(access, { target })).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noDocAccess,
            ...roleNotAllowed,
            ...notShareable,
          }),
        ),

      createFolder: (member, name) =>
        run(createDocFolder(member, { name })).pipe(
          Effect.catchTags({
            ...memberFailures,
            DocFolderNameNotValid: () => Effect.fail(invalidFolderName),
          }),
        ),

      renameFolder: (member, rawFolderId, name) =>
        run(renameDocFolder(member, { folderId: rawFolderId, name })).pipe(
          Effect.catchTags({
            ...memberFailures,
            DocFolderNameNotValid: () => Effect.fail(invalidFolderName),
            DocFolderNotFound: folderNotFound,
          }),
        ),

      arrangeFolder: (member, rawFolderId, after) =>
        run(arrangeDocFolder(member, { folderId: rawFolderId, after })).pipe(
          Effect.catchTags({
            ...memberFailures,
            DocFolderNotFound: folderNotFound,
            ...placeChanged,
          }),
        ),

      deleteFolder: (member, rawFolderId) =>
        run(deleteDocFolder(member, { folderId: rawFolderId })).pipe(
          Effect.catchTags({ ...memberFailures, DocFolderNotFound: folderNotFound }),
        ),

      rolesOf: (access, userIds) =>
        run(readDocRolesForUsers(access, userIds)).pipe(Effect.catchTags(databaseFailures)),

      docIdsOf: (member, userId) =>
        run(listDocIdsForWorkspaceMember(member, userId, docRoomsToldPerPerson)).pipe(
          Effect.catchTags(databaseFailures),
        ),

      rolesOnDocs: (scope, userId, docIds) =>
        run(readDocRolesOfUser(scope, userId, docIds)).pipe(Effect.catchTags(databaseFailures)),

      rolesOfUsersOnDocs: (member, userIds, docIds) =>
        run(readDocRolesOnDocs(member, userIds, docIds)).pipe(Effect.catchTags(databaseFailures)),

      docIdsSharedWith: (access) =>
        run(listDocIdsSharedWithChannel(access)).pipe(Effect.catchTags(databaseFailures)),

      listComments: (access) =>
        run(listDocComments(access)).pipe(
          Effect.catchTags({ ...databaseFailures, ...roleNotAllowed }),
        ),

      createComment: (access, input) =>
        run(createDocComment(access, input)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noDocAccess,
            ...roleNotAllowed,
            DocCommentBodyNotValid: () => Effect.fail(invalidCommentBody),
            DocCommentQuoteNotValid: () => Effect.fail(invalidCommentQuote),
            DocCommentTargetNotValid: () => Effect.fail(invalidCommentTarget),
            DocCommentLimitReached: () => Effect.fail(commentLimitReached),
          }),
        ),

      replyToComment: (access, rawCommentId, input) =>
        run(replyToDocComment(access, rawCommentId, input)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noDocAccess,
            ...roleNotAllowed,
            ...commentNotFound,
            DocCommentBodyNotValid: () => Effect.fail(invalidCommentBody),
          }),
        ),

      setCommentResolved: (access, rawCommentId, resolved) =>
        run(setDocCommentResolved(access, rawCommentId, resolved)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noDocAccess,
            ...roleNotAllowed,
            ...commentNotFound,
          }),
        ),

      listVersions: (access) =>
        run(listDocVersions(access)).pipe(
          Effect.catchTags({ ...databaseFailures, ...roleNotAllowed }),
        ),

      getVersion: (access, rawVersionId) =>
        run(getDocVersion(access, rawVersionId)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            ...roleNotAllowed,
            DocVersionNotFound: () => Effect.fail(docVersionNotFound),
          }),
        ),

      openAgentCall: (access, input) =>
        run(openDocAgentCall(access, input)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noDocAccess,
            ...roleNotAllowed,
            ...placeChanged,
            DocAgentRunFull: () => Effect.fail(agentRunFull),
            DocAgentCallIdTaken: () => Effect.fail(agentCallIdTaken),
          }),
        ),

      dropAgentCalls: (access, callIds, options) =>
        run(dropDocAgentCalls(access, callIds, options)).pipe(Effect.catchTags(databaseFailures)),

      readAgentCall: (access, callId) =>
        run(readDocAgentCall(access, callId)).pipe(
          Effect.catchTags({ ...databaseFailures, ...noDocAccess }),
        ),

      settleAgentWork: (access, done, summarize) =>
        run(settleDocAgentWork(access, done, summarize)).pipe(
          Effect.catchTags({ ...databaseFailures, ...noDocAccess }),
        ),

      agentPeople: (access, userIds) =>
        run(readDocAgentPeople(access, userIds)).pipe(
          Effect.catchTags({ ...databaseFailures, ...noDocAccess }),
        ),

      listAgentRuns: (access) =>
        run(listDocAgentRuns(access)).pipe(
          Effect.catchTags({ ...databaseFailures, ...noDocAccess }),
        ),

      getAgentRun: (access, rawRunId) =>
        run(getDocAgentRun(access, rawRunId)).pipe(
          Effect.catchTags({ ...databaseFailures, ...noDocAccess, ...agentRunNotFound }),
        ),

      readAgentUndo: (access, rawRunId) =>
        run(readDocAgentUndo(access, rawRunId)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noDocAccess,
            ...roleNotAllowed,
            ...agentRunNotFound,
          }),
        ),
    });
  };
}

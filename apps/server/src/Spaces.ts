import {
  type ArrangedFor,
  arrangeDoc,
  arrangeSpace,
  arrangeSpaceFolder,
  createDocInSpace,
  createSpace,
  createSpaceFolder,
  type Database,
  type DocBlockInput,
  type DeletedSpace,
  type DeletedSpaceFolder,
  type DocAccess,
  type DocArranged,
  type DocCreatedInSpace,
  type DocMovedToSpace,
  type DocSummary,
  deleteSpace,
  deleteSpaceFolder,
  dropAbandonedSpacePublishes,
  dropSpacePublish,
  dropUnfinishedSpacePublish,
  findSpaceAccess,
  finishSpacePublish,
  findSpaceAccessForUser,
  getSpace,
  type LeftSpace,
  leaveSpace,
  listSpaceDocs,
  listSpaces,
  moveDocToSpace,
  moveDocToSpaceFolder,
  type PlacedRef,
  removeSpaceMember,
  renameSpaceFolder,
  type SpaceAccess,
  type SpaceCreated,
  type SpaceDetails,
  type SpaceEditorPromoted,
  type SpaceFolder,
  type SpaceFolderChanged,
  type SpaceMemberRemoved,
  type SpaceMemberSet,
  type SpacePublishFinished,
  type SpacePublishRequestDrop,
  type SpacePublishStarted,
  type SpaceSummary,
  type SpaceUpdated,
  setSpaceMember,
  startSpacePublish,
  sweepAbandonedSpacePublishes,
  sweepSpacesWithoutEditor,
  updateSpace,
  type WorkspaceMember,
} from "@zeke/db";
import {
  type ArrangeRequest,
  type DocActionNotAllowed,
  type DocKind,
  type DocNotFound,
  type DocPlaceChanged,
  type DocRole,
  InvalidWorkspaceRequest,
  type SetDocSpaceFolderRequest,
  SpaceActionNotAllowed,
  SpaceFolderNotFound,
  SpaceLastEditor,
  SpaceMemberNotAddable,
  SpaceNotFound,
  type WorkspaceNotFound,
  WorkspacesUnavailable,
} from "@zeke/shared/Server";
import {
  docTitleMaxLength,
  spaceDescriptionMaxLength,
  spaceNameMaxLength,
} from "@zeke/shared/docRules";
import { Context, Effect } from "effect";
import type { SignedInUser } from "./Auth.ts";
import { docActionNotAllowed, docNotFound, docPlaceChanged, invalidFolderName } from "./Docs.ts";
import { databaseFailures, memberFailures, runOn, workspacesUnavailable } from "./Workspaces.ts";

/** A request id sent again for another Space or kind (`spacePublishes.ts` in `@zeke/db`). */
export const publishRequestReused = new InvalidWorkspaceRequest({
  message:
    "This request id was already used to publish something else. Start a new publish with a new request id.",
});

/** A seed naming an image that was not staged for this publish by its publisher. */
export const publishImageMissing = new InvalidWorkspaceRequest({
  message:
    "The document names an image that was not uploaded for this publish. Nothing was published.",
});

/** An unfinished publish that failed elsewhere meanwhile: a retry starts over. */
export const publishDropped = new WorkspacesUnavailable({
  message: "This publish did not finish. Try again to start it over.",
});

/**
 * The one answer for a Space the person is not in: one that does not
 * exist, an id that is not a uuid, a Space of another workspace, and a
 * Space they are not a member of, owners' and admins' of the workspace
 * included. Every such answer is this value, so the bodies are identical
 * byte for byte.
 */
export const spaceNotFound = new SpaceNotFound({
  message: "This Space does not exist, or you are not in it.",
});

export const spaceActionNotAllowed = new SpaceActionNotAllowed({
  message: "Your role in this Space does not allow this.",
});

export const spaceLastEditor = new SpaceLastEditor({
  message: "A Space needs at least one person who can edit it.",
});

/** The one answer for a folder that is not in this Space, one of another Space included. */
export const spaceFolderNotFound = new SpaceFolderNotFound({
  message: "This folder does not exist.",
});

const invalidName = new InvalidWorkspaceRequest({
  message: `A Space name must have 1 to ${spaceNameMaxLength} characters, with no NUL character.`,
});

const invalidDescription = new InvalidWorkspaceRequest({
  message: `A Space description can be at most ${spaceDescriptionMaxLength} characters, with no NUL character.`,
});

const memberNotAddable = new SpaceMemberNotAddable({
  message: "This person cannot be added to this Space.",
});

// Only a user id no person can have (a NUL in it) reaches removal's refusal.
const invalidMember = new InvalidWorkspaceRequest({ message: "Not a valid person." });

/** A doc title over `docTitleMaxLength` or with a NUL character. */
export const invalidTitle = new InvalidWorkspaceRequest({
  message: `A doc title can be at most ${docTitleMaxLength} characters, with no NUL character.`,
});

const noSpaceAccess = { NoSpaceAccess: () => Effect.fail(spaceNotFound) };

const roleNotAllowed = { SpaceRoleNotAllowed: () => Effect.fail(spaceActionNotAllowed) };

const lastEditor = { SpaceLastEditor: () => Effect.fail(spaceLastEditor) };

const noSuchFolder = { SpaceFolderNotFound: () => Effect.fail(spaceFolderNotFound) };

const folderNameNotValid = { DocFolderNameNotValid: () => Effect.fail(invalidFolderName) };

const placeChanged = { DocPlaceChanged: () => Effect.fail(docPlaceChanged) };

const docFailures = {
  NoDocAccess: () => Effect.fail(docNotFound),
  DocRoleNotAllowed: () => Effect.fail(docActionNotAllowed),
};

const nameFailures = {
  SpaceNameNotValid: () => Effect.fail(invalidName),
  SpaceDescriptionNotValid: () => Effect.fail(invalidDescription),
};

type Unavailable = WorkspaceNotFound | WorkspacesUnavailable;

type SpaceWriteFailure = SpaceActionNotAllowed | SpaceNotFound | Unavailable;

type DocArrangeFailure =
  DocPlaceChanged | DocActionNotAllowed | DocNotFound | SpaceActionNotAllowed | Unavailable;

/**
 * Spaces. The routes in `spaceRoutes.ts` use this service after sign-in;
 * `Server.ts` picks the implementation, and tests provide their own.
 *
 * {@link Spaces.accessForUser} and {@link Spaces.accessOf} are the Space
 * check on the server: every route that names one Space gets its
 * `SpaceAccess` from one of them, never from an id it trusts. The rules are
 * at the top of `packages/db/src/spaces.ts`.
 */
export class Spaces extends Context.Service<
  Spaces,
  {
    /**
     * Checks that the signed-in person is an active member of
     * `rawWorkspaceId` and of the Space `rawSpaceId` names, in one query.
     * Fails with `WorkspaceNotFound` before `SpaceNotFound`.
     */
    readonly accessForUser: (
      user: SignedInUser,
      rawWorkspaceId: string,
      rawSpaceId: string,
    ) => Effect.Effect<
      { readonly member: WorkspaceMember; readonly access: SpaceAccess },
      SpaceNotFound | Unavailable
    >;

    /** Checks that the member is in the Space `rawSpaceId` names (a request body's id). */
    readonly accessOf: (
      member: WorkspaceMember,
      rawSpaceId: string,
    ) => Effect.Effect<SpaceAccess, SpaceNotFound | Unavailable>;

    /** The Spaces the member is in, by name. */
    readonly list: (
      member: WorkspaceMember,
    ) => Effect.Effect<ReadonlyArray<SpaceSummary>, WorkspacesUnavailable>;

    /**
     * Creates a Space with the member as its editor and, in the same write,
     * its first members with one role; one who may not be added refuses it all.
     */
    readonly create: (
      member: WorkspaceMember,
      input: {
        readonly name: string;
        readonly description?: string | null;
        readonly members?: { readonly userIds: ReadonlyArray<string>; readonly role: DocRole };
      },
    ) => Effect.Effect<SpaceCreated, InvalidWorkspaceRequest | SpaceMemberNotAddable | Unavailable>;

    /** The Space with its members. */
    readonly get: (access: SpaceAccess) => Effect.Effect<SpaceDetails, SpaceNotFound | Unavailable>;

    /** Renames or describes the Space; its editors only. */
    readonly update: (
      access: SpaceAccess,
      input: { readonly name?: string; readonly description?: string | null },
    ) => Effect.Effect<
      SpaceUpdated,
      InvalidWorkspaceRequest | SpaceActionNotAllowed | SpaceNotFound | Unavailable
    >;

    /** Deletes the Space: its creator while a member, else any editor. */
    readonly delete: (
      access: SpaceAccess,
    ) => Effect.Effect<DeletedSpace, SpaceActionNotAllowed | SpaceNotFound | Unavailable>;

    /** The Space's documents of `kinds`, most recently changed first. */
    readonly listDocs: (
      access: SpaceAccess,
      kinds: ReadonlyArray<DocKind>,
    ) => Effect.Effect<ReadonlyArray<DocSummary>, SpaceNotFound | Unavailable>;

    /**
     * Creates a document in the Space, optionally in one of its folders, at
     * stored format `formatVersion` (its kind's first when left out); its
     * editors only.
     */
    readonly createDoc: (
      access: SpaceAccess,
      input: {
        readonly title?: string;
        readonly folderId?: string | null;
        readonly kind?: DocKind;
        readonly formatVersion?: number;
      },
    ) => Effect.Effect<
      DocCreatedInSpace,
      InvalidWorkspaceRequest | SpaceFolderNotFound | SpaceWriteFailure
    >;

    /**
     * Starts publishing a `kind` doc into the Space under the publisher's
     * `requestId`, or finds the publish a retry already started
     * (`startSpacePublish`); its editors only.
     */
    readonly startPublish: (
      access: SpaceAccess,
      input: { readonly requestId: string; readonly kind: DocKind },
    ) => Effect.Effect<
      SpacePublishStarted,
      InvalidWorkspaceRequest | SpaceActionNotAllowed | SpaceNotFound | Unavailable
    >;

    /**
     * Finishes a started publish once the doc's room holds its state:
     * checks the role again, then the doc and its readable copy appear in
     * the Space together (`finishSpacePublish`); its editors only.
     */
    readonly finishPublish: (
      access: SpaceAccess,
      input: {
        readonly requestId: string;
        /** The doc id `startPublish` answered this attempt. */
        readonly docId: string;
        readonly kind: DocKind;
        readonly title?: string;
        readonly formatVersion: number;
        readonly blocks: ReadonlyArray<DocBlockInput>;
        readonly editedAt: Date;
        readonly editedByUserId?: string | null | undefined;
        readonly snapshot: Uint8Array;
        /** The images the state names, each staged for this publish. */
        readonly imageIds?: ReadonlyArray<string>;
      },
    ) => Effect.Effect<
      SpacePublishFinished,
      InvalidWorkspaceRequest | SpaceActionNotAllowed | SpaceNotFound | Unavailable
    >;

    /**
     * Drops the person's own unfinished publish of `requestId`, as long as
     * it is still the attempt on `docId` (`dropSpacePublish`).
     */
    readonly dropPublish: (
      access: SpaceAccess,
      input: { readonly requestId: string; readonly docId: string },
    ) => Effect.Effect<"dropped" | "gone" | "finished", Unavailable>;

    /**
     * Drops the person's own unfinished publish of `requestId` in the
     * Space, whatever its doc id, with its staged images
     * (`dropUnfinishedSpacePublish`): for images refused while staging, or
     * a client that stopped before sending the seed. A finished publish is
     * left alone. On `dropped` the caller wipes the doc id's room.
     */
    readonly dropUnfinishedPublish: (
      access: SpaceAccess,
      requestId: string,
    ) => Effect.Effect<SpacePublishRequestDrop, Unavailable>;

    /**
     * Drops the person's publishes left unfinished for a day, in their own
     * transaction (`dropAbandonedSpacePublishes`), and answers their doc
     * ids, whose rooms the caller wipes. Run before a publish starts or an
     * image is staged. It never fails: a failure is logged and answers
     * none, for the next publish or the hourly sweep to pick up.
     */
    readonly dropAbandonedPublishes: (access: SpaceAccess) => Effect.Effect<ReadonlyArray<string>>;

    /** Adds a member or changes their role; its editors only. */
    readonly setMember: (
      access: SpaceAccess,
      input: { readonly userId: string; readonly role: DocRole },
    ) => Effect.Effect<
      SpaceMemberSet,
      | InvalidWorkspaceRequest
      | SpaceActionNotAllowed
      | SpaceLastEditor
      | SpaceMemberNotAddable
      | SpaceNotFound
      | Unavailable
    >;

    /** Removes another member; its editors only. */
    readonly removeMember: (
      access: SpaceAccess,
      userId: string,
    ) => Effect.Effect<
      SpaceMemberRemoved,
      | InvalidWorkspaceRequest
      | SpaceActionNotAllowed
      | SpaceLastEditor
      | SpaceNotFound
      | Unavailable
    >;

    /** Leaves the Space. */
    readonly leave: (
      access: SpaceAccess,
    ) => Effect.Effect<LeftSpace, SpaceLastEditor | SpaceNotFound | Unavailable>;

    /**
     * Moves the doc `doc` names into the Space `space` names, from outside
     * a Space or from another one, on top of the Space or of one of its
     * folders; the doc's owner only, into a Space they edit.
     */
    readonly moveDoc: (
      doc: DocAccess,
      space: SpaceAccess,
      input: { readonly folderId?: string | null },
    ) => Effect.Effect<
      DocMovedToSpace,
      DocActionNotAllowed | DocNotFound | SpaceFolderNotFound | SpaceWriteFailure
    >;

    /**
     * Puts the doc after another item of the place it is in, or on top: in
     * a Space its editors, outside one the doc's owner. With `place`,
     * `DocPlaceChanged` for a doc that is not there any more.
     */
    readonly arrangeDoc: (
      doc: DocAccess,
      request: ArrangeRequest,
    ) => Effect.Effect<DocArranged, DocArrangeFailure>;

    /**
     * Puts a document of a Space in one of its folders, or out of any; the
     * Space's editors only. `DocPlaceChanged` for one in another Space than
     * the request's.
     */
    readonly setDocFolder: (
      doc: DocAccess,
      request: typeof SetDocSpaceFolderRequest.Type,
    ) => Effect.Effect<DocArranged, SpaceFolderNotFound | DocArrangeFailure>;

    /** Creates a folder in the Space; its editors only. */
    readonly createFolder: (
      access: SpaceAccess,
      name: string,
    ) => Effect.Effect<SpaceFolderChanged, InvalidWorkspaceRequest | SpaceWriteFailure>;

    /** Renames a folder of the Space; its editors only. */
    readonly renameFolder: (
      access: SpaceAccess,
      rawFolderId: string,
      name: string,
    ) => Effect.Effect<
      SpaceFolderChanged,
      InvalidWorkspaceRequest | SpaceFolderNotFound | SpaceWriteFailure
    >;

    /** Deletes a folder of the Space, whose documents move to its top; its editors only. */
    readonly deleteFolder: (
      access: SpaceAccess,
      rawFolderId: string,
    ) => Effect.Effect<DeletedSpaceFolder, SpaceFolderNotFound | SpaceWriteFailure>;

    /** Puts a folder after another item at the Space's top, or first; its editors only. */
    readonly arrangeFolder: (
      access: SpaceAccess,
      rawFolderId: string,
      after: PlacedRef | null,
    ) => Effect.Effect<
      { readonly folder: SpaceFolder } & ArrangedFor,
      DocPlaceChanged | SpaceFolderNotFound | SpaceWriteFailure
    >;

    /** Puts the Space after another in the person's own list, or first. Answers whether it moved. */
    readonly arrange: (
      access: SpaceAccess,
      rawAfterSpaceId: string | null,
    ) => Effect.Effect<boolean, DocPlaceChanged | SpaceNotFound | Unavailable>;

    /**
     * The hourly sweep (`sweepSpacesWithoutEditor`): each Space left with
     * active members but no active editor, as when an editor's guest access
     * ends, gives `edit` to its longest-standing active member. It never
     * deletes a Space. Answers the Spaces it promoted in, for `Server.ts`
     * to tell their people and documents' rooms within the run's budget
     * (`tellSweepSpacesPromoted` in `spacesSweep.ts`). It never fails: a failure is logged,
     * answers none, and the next run goes on.
     */
    readonly sweep: Effect.Effect<ReadonlyArray<SpaceEditorPromoted>>;

    /**
     * The hourly sweep of abandoned publishes
     * (`sweepAbandonedSpacePublishes`): drops at most `limit` publishes left
     * unfinished for a day, anyone's, and answers their doc ids, whose
     * rooms the caller wipes. It never fails: a failure is logged, answers
     * none, and the next run goes on.
     */
    readonly sweepAbandonedPublishes: (limit: number) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("@zeke/server/Spaces") {
  /** For a server without a database: every call answers 503, as `Docs.unavailable`. */
  static readonly unavailable = Spaces.of({
    accessForUser: () => Effect.fail(workspacesUnavailable),
    accessOf: () => Effect.fail(workspacesUnavailable),
    list: () => Effect.fail(workspacesUnavailable),
    create: () => Effect.fail(workspacesUnavailable),
    get: () => Effect.fail(workspacesUnavailable),
    update: () => Effect.fail(workspacesUnavailable),
    delete: () => Effect.fail(workspacesUnavailable),
    listDocs: () => Effect.fail(workspacesUnavailable),
    createDoc: () => Effect.fail(workspacesUnavailable),
    startPublish: () => Effect.fail(workspacesUnavailable),
    finishPublish: () => Effect.fail(workspacesUnavailable),
    dropPublish: () => Effect.fail(workspacesUnavailable),
    dropUnfinishedPublish: () => Effect.fail(workspacesUnavailable),
    dropAbandonedPublishes: () => Effect.succeed([]),
    setMember: () => Effect.fail(workspacesUnavailable),
    removeMember: () => Effect.fail(workspacesUnavailable),
    leave: () => Effect.fail(workspacesUnavailable),
    moveDoc: () => Effect.fail(workspacesUnavailable),
    arrangeDoc: () => Effect.fail(workspacesUnavailable),
    setDocFolder: () => Effect.fail(workspacesUnavailable),
    createFolder: () => Effect.fail(workspacesUnavailable),
    renameFolder: () => Effect.fail(workspacesUnavailable),
    deleteFolder: () => Effect.fail(workspacesUnavailable),
    arrangeFolder: () => Effect.fail(workspacesUnavailable),
    arrange: () => Effect.fail(workspacesUnavailable),
    sweep: Effect.succeed([]),
    sweepAbandonedPublishes: () => Effect.succeed([]),
  });

  /**
   * For a server with a database. `sweepOnly` keeps a test's sweep to its
   * own workspaces.
   */
  static readonly fromDatabase = (
    database: Database["Service"],
    options: { readonly sweepOnly?: ReadonlyArray<string> } = {},
  ) => {
    const run = runOn(database);
    const only = options.sweepOnly === undefined ? {} : { onlyWorkspaceIds: options.sweepOnly };

    return Spaces.of({
      accessForUser: (user, rawWorkspaceId, rawSpaceId) =>
        run(
          findSpaceAccessForUser({
            workspaceId: rawWorkspaceId,
            userId: user.id,
            spaceId: rawSpaceId,
          }),
        ).pipe(Effect.catchTags({ ...memberFailures, ...noSpaceAccess })),

      accessOf: (member, rawSpaceId) =>
        run(findSpaceAccess(member, rawSpaceId)).pipe(
          Effect.catchTags({ ...memberFailures, ...noSpaceAccess }),
        ),

      list: (member) => run(listSpaces(member)).pipe(Effect.catchTags(databaseFailures)),

      create: (member, input) =>
        run(createSpace(member, input)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...nameFailures,
            SpaceMemberTargetInvalid: () => Effect.fail(memberNotAddable),
          }),
        ),

      get: (access) =>
        run(getSpace(access)).pipe(Effect.catchTags({ ...databaseFailures, ...noSpaceAccess })),

      update: (access, input) =>
        run(updateSpace(access, input)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noSpaceAccess,
            ...roleNotAllowed,
            ...nameFailures,
          }),
        ),

      delete: (access) =>
        run(deleteSpace(access)).pipe(
          Effect.catchTags({ ...memberFailures, ...noSpaceAccess, ...roleNotAllowed }),
        ),

      listDocs: (access, kinds) =>
        run(listSpaceDocs(access, { kinds })).pipe(
          Effect.catchTags({ ...databaseFailures, ...noSpaceAccess }),
        ),

      createDoc: (access, input) =>
        run(createDocInSpace(access, input)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noSuchFolder,
            ...noSpaceAccess,
            ...roleNotAllowed,
            DocTitleNotValid: () => Effect.fail(invalidTitle),
          }),
        ),

      startPublish: (access, input) =>
        run(startSpacePublish(access, input)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noSpaceAccess,
            ...roleNotAllowed,
            SpacePublishRequestReused: () => Effect.fail(publishRequestReused),
          }),
        ),

      finishPublish: (access, input) =>
        run(finishSpacePublish(access, input)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noSpaceAccess,
            ...roleNotAllowed,
            DocTitleNotValid: () => Effect.fail(invalidTitle),
            SpacePublishRequestReused: () => Effect.fail(publishRequestReused),
            SpacePublishDropped: () => Effect.fail(publishDropped),
            SpacePublishImageMissing: () => Effect.fail(publishImageMissing),
          }),
        ),

      dropPublish: (access, input) =>
        run(dropSpacePublish(access, input)).pipe(Effect.catchTags(databaseFailures)),

      dropUnfinishedPublish: (access, requestId) =>
        run(dropUnfinishedSpacePublish(access, requestId)).pipe(Effect.catchTags(databaseFailures)),

      dropAbandonedPublishes: (access) =>
        run(dropAbandonedSpacePublishes(access)).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "Dropping a person's abandoned Space publishes failed; the sweep will.",
              cause,
            ).pipe(Effect.as<ReadonlyArray<string>>([])),
          ),
        ),

      setMember: (access, input) =>
        run(setSpaceMember(access, input)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noSpaceAccess,
            ...roleNotAllowed,
            ...lastEditor,
            SpaceMemberTargetInvalid: () => Effect.fail(memberNotAddable),
          }),
        ),

      removeMember: (access, userId) =>
        run(removeSpaceMember(access, { userId })).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noSpaceAccess,
            ...roleNotAllowed,
            ...lastEditor,
            SpaceMemberTargetInvalid: () => Effect.fail(invalidMember),
          }),
        ),

      leave: (access) =>
        run(leaveSpace(access)).pipe(
          Effect.catchTags({ ...memberFailures, ...noSpaceAccess, ...lastEditor }),
        ),

      moveDoc: (doc, space, input) =>
        run(moveDocToSpace(doc, space, input)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noSpaceAccess,
            ...roleNotAllowed,
            ...docFailures,
            ...noSuchFolder,
          }),
        ),

      arrangeDoc: (doc, request) =>
        run(arrangeDoc(doc, request)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...roleNotAllowed,
            ...docFailures,
            ...placeChanged,
          }),
        ),

      setDocFolder: (doc, request) =>
        run(moveDocToSpaceFolder(doc, request)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...roleNotAllowed,
            ...docFailures,
            ...placeChanged,
            ...noSuchFolder,
            // A doc outside a Space: refused as a move the doc does not allow.
            DocNotShareable: () => Effect.fail(docActionNotAllowed),
          }),
        ),

      createFolder: (access, name) =>
        run(createSpaceFolder(access, { name })).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noSpaceAccess,
            ...roleNotAllowed,
            ...folderNameNotValid,
          }),
        ),

      renameFolder: (access, rawFolderId, name) =>
        run(renameSpaceFolder(access, { folderId: rawFolderId, name })).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noSpaceAccess,
            ...roleNotAllowed,
            ...noSuchFolder,
            ...folderNameNotValid,
          }),
        ),

      deleteFolder: (access, rawFolderId) =>
        run(deleteSpaceFolder(access, { folderId: rawFolderId })).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noSpaceAccess,
            ...roleNotAllowed,
            ...noSuchFolder,
          }),
        ),

      arrangeFolder: (access, rawFolderId, after) =>
        run(arrangeSpaceFolder(access, { folderId: rawFolderId, after })).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noSpaceAccess,
            ...roleNotAllowed,
            ...placeChanged,
            ...noSuchFolder,
          }),
        ),

      arrange: (access, rawAfterSpaceId) =>
        run(arrangeSpace(access, { afterSpaceId: rawAfterSpaceId })).pipe(
          Effect.catchTags({ ...memberFailures, ...noSpaceAccess, ...placeChanged }),
        ),

      sweep: run(sweepSpacesWithoutEditor(only)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("The Spaces sweep failed; the next run goes on.", cause).pipe(
            Effect.as<ReadonlyArray<SpaceEditorPromoted>>([]),
          ),
        ),
      ),

      sweepAbandonedPublishes: (limit) =>
        run(sweepAbandonedSpacePublishes({ limit, ...only })).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "The abandoned Space publishes sweep failed; the next run goes on.",
              cause,
            ).pipe(Effect.as<ReadonlyArray<string>>([])),
          ),
        ),
    });
  };
}

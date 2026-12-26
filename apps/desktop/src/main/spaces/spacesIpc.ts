import {
  DocRole,
  SpaceDetails,
  SpaceFolder,
  spaceFirstMembersMax,
  SpacesView,
  type SpacesViewEncoded,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import type { DocsAnswer } from "../../docsIpc.ts";
import { IpcChannel } from "../../ipc.ts";
import type { SpaceDetailsEncoded, SpaceFolderEncoded } from "../../spacesIpc.ts";
import {
  After,
  decodeSpaceCall,
  decodeWorkspace,
  notValidSentence,
  Uuid,
  Workspace,
} from "../docs/docsIpc.ts";
import { Spaces } from "./Spaces.ts";

/**
 * The main process's answers to the window's Space calls, without
 * Electron, like `docs/docsIpc.ts`: the window is not trusted, so its
 * arguments are decoded here once, and a bad one changes nothing.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeSpacesView = Schema.encodeSync(SpacesView);
const encodeDetails = Schema.encodeSync(SpaceDetails);
const encodeFolder = Schema.encodeSync(SpaceFolder);

/** Sizes are checked loosely here; `Spaces` and the server apply the real limits. */
const decodeCreate = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace,
    request: Schema.Struct({
      name: Schema.String.check(Schema.isMaxLength(2_000)),
      description: Schema.NullOr(Schema.String.check(Schema.isMaxLength(10_000))),
      memberIds: Schema.Array(Schema.String.check(Schema.isMaxLength(100))).check(
        Schema.isMaxLength(spaceFirstMembersMax),
      ),
      role: DocRole,
    }),
  }),
);

const decodeUpdate = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace,
    spaceId: Uuid,
    edit: Schema.Struct({
      name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_000))),
      description: Schema.optionalKey(
        Schema.NullOr(Schema.String.check(Schema.isMaxLength(10_000))),
      ),
    }).check(
      Schema.makeFilter((edit) => edit.name !== undefined || edit.description !== undefined, {
        title: "SpaceEdit",
      }),
    ),
  }),
);

/**
 * A member's id goes into the server's URL path (`encodeURIComponent`
 * leaves `.` and `..` as they are, and `new URL` would collapse them), so
 * one that could name another path is refused here.
 */
const UserId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(100),
  Schema.makeFilter((id) => id !== "." && id !== ".." && !/[/\\]/.test(id), {
    title: "UserId",
  }),
);
const decodeSetMember = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace,
    spaceId: Uuid,
    userId: UserId,
    role: DocRole,
  }),
);
const decodeRemoveMember = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace,
    spaceId: Uuid,
    userId: UserId,
  }),
);

/** A folder's name: its size is checked loosely here, as a Space's. */
const FolderName = Schema.String.check(Schema.isMaxLength(2_000));
const decodeArrangeSpace = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, spaceId: Uuid, after: Schema.NullOr(Uuid) }),
);
const decodeCreateFolder = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, spaceId: Uuid, name: FolderName }),
);
const decodeRenameFolder = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, spaceId: Uuid, folderId: Uuid, name: FolderName }),
);
const decodeFolderCall = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, spaceId: Uuid, folderId: Uuid }),
);
const decodeArrangeFolder = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, spaceId: Uuid, folderId: Uuid, after: After }),
);

const encodedFolder = (answer: DocsAnswer<SpaceFolder>): DocsAnswer<SpaceFolderEncoded> =>
  answer.status === "error" ? answer : { status: "done", value: encodeFolder(answer.value) };

/** An answer carrying a Space's details, encoded for the window. */
const encodedDetails = (answer: DocsAnswer<SpaceDetails>): DocsAnswer<SpaceDetailsEncoded> =>
  answer.status === "error" ? answer : { status: "done", value: encodeDetails(answer.value) };

/** What each Space channel answers the window. */
interface SpacesIpcAnswers {
  readonly [IpcChannel.getSpaces]: SpacesViewEncoded;
  readonly [IpcChannel.refreshSpaces]: SpacesViewEncoded;
  readonly [IpcChannel.openSpaceHome]: void;
  readonly [IpcChannel.createSpace]: DocsAnswer<SpaceDetailsEncoded>;
  readonly [IpcChannel.updateSpace]: DocsAnswer<SpaceDetailsEncoded>;
  readonly [IpcChannel.deleteSpace]: DocsAnswer<null>;
  readonly [IpcChannel.setSpaceMember]: DocsAnswer<SpaceDetailsEncoded>;
  readonly [IpcChannel.removeSpaceMember]: DocsAnswer<SpaceDetailsEncoded>;
  readonly [IpcChannel.leaveSpace]: DocsAnswer<null>;
  readonly [IpcChannel.arrangeSpace]: DocsAnswer<null>;
  readonly [IpcChannel.createSpaceFolder]: DocsAnswer<SpaceFolderEncoded>;
  readonly [IpcChannel.renameSpaceFolder]: DocsAnswer<SpaceFolderEncoded>;
  readonly [IpcChannel.deleteSpaceFolder]: DocsAnswer<null>;
  readonly [IpcChannel.arrangeSpaceFolder]: DocsAnswer<SpaceFolderEncoded>;
}

export type SpacesIpcHandlers = {
  readonly [Channel in keyof SpacesIpcAnswers]: (
    input: unknown,
  ) => Effect.Effect<SpacesIpcAnswers[Channel]>;
};

const notValid = { status: "error", message: notValidSentence } as const;

export const makeSpacesIpcHandlers = Effect.gen(function* () {
  const spaces = yield* Spaces;
  const viewNow = Effect.map(spaces.view, encodeSpacesView);
  const handlers: SpacesIpcHandlers = {
    [IpcChannel.getSpaces]: () => viewNow,
    [IpcChannel.refreshSpaces]: (input) =>
      Option.match(decodeWorkspace(input), {
        onNone: () => viewNow,
        onSome: ({ accountId, workspaceId }) =>
          spaces.refresh(accountId, workspaceId).pipe(Effect.andThen(viewNow)),
      }),
    [IpcChannel.openSpaceHome]: (input) =>
      Option.match(decodeSpaceCall(input), {
        onNone: () => Effect.void,
        onSome: ({ accountId, workspaceId, spaceId }) =>
          spaces.openHome(accountId, workspaceId, spaceId),
      }),
    [IpcChannel.createSpace]: (input) =>
      Option.match(decodeCreate(input), {
        onNone: () => Effect.succeed(notValid),
        onSome: ({ accountId, workspaceId, request }) =>
          Effect.map(spaces.createSpace(accountId, workspaceId, request), encodedDetails),
      }),
    [IpcChannel.updateSpace]: (input) =>
      Option.match(decodeUpdate(input), {
        onNone: () => Effect.succeed(notValid),
        onSome: ({ accountId, workspaceId, spaceId, edit }) =>
          Effect.map(spaces.updateSpace(accountId, workspaceId, spaceId, edit), encodedDetails),
      }),
    [IpcChannel.deleteSpace]: (input) =>
      Option.match(decodeSpaceCall(input), {
        onNone: () => Effect.succeed(notValid),
        onSome: ({ accountId, workspaceId, spaceId }) =>
          spaces.deleteSpace(accountId, workspaceId, spaceId),
      }),
    [IpcChannel.setSpaceMember]: (input) =>
      Option.match(decodeSetMember(input), {
        onNone: () => Effect.succeed(notValid),
        onSome: ({ accountId, workspaceId, spaceId, userId, role }) =>
          Effect.map(
            spaces.setSpaceMember(accountId, workspaceId, spaceId, userId, role),
            encodedDetails,
          ),
      }),
    [IpcChannel.removeSpaceMember]: (input) =>
      Option.match(decodeRemoveMember(input), {
        onNone: () => Effect.succeed(notValid),
        onSome: ({ accountId, workspaceId, spaceId, userId }) =>
          Effect.map(
            spaces.removeSpaceMember(accountId, workspaceId, spaceId, userId),
            encodedDetails,
          ),
      }),
    [IpcChannel.leaveSpace]: (input) =>
      Option.match(decodeSpaceCall(input), {
        onNone: () => Effect.succeed(notValid),
        onSome: ({ accountId, workspaceId, spaceId }) =>
          spaces.leaveSpace(accountId, workspaceId, spaceId),
      }),
    [IpcChannel.arrangeSpace]: (input) =>
      Option.match(decodeArrangeSpace(input), {
        onNone: () => Effect.succeed(notValid),
        onSome: ({ accountId, workspaceId, spaceId, after }) =>
          spaces.arrangeSpace(accountId, workspaceId, spaceId, after),
      }),
    [IpcChannel.createSpaceFolder]: (input) =>
      Option.match(decodeCreateFolder(input), {
        onNone: () => Effect.succeed(notValid),
        onSome: ({ accountId, workspaceId, spaceId, name }) =>
          Effect.map(
            spaces.createSpaceFolder(accountId, workspaceId, spaceId, name),
            encodedFolder,
          ),
      }),
    [IpcChannel.renameSpaceFolder]: (input) =>
      Option.match(decodeRenameFolder(input), {
        onNone: () => Effect.succeed(notValid),
        onSome: ({ accountId, workspaceId, spaceId, folderId, name }) =>
          Effect.map(
            spaces.renameSpaceFolder(accountId, workspaceId, spaceId, folderId, name),
            encodedFolder,
          ),
      }),
    [IpcChannel.deleteSpaceFolder]: (input) =>
      Option.match(decodeFolderCall(input), {
        onNone: () => Effect.succeed(notValid),
        onSome: ({ accountId, workspaceId, spaceId, folderId }) =>
          spaces.deleteSpaceFolder(accountId, workspaceId, spaceId, folderId),
      }),
    [IpcChannel.arrangeSpaceFolder]: (input) =>
      Option.match(decodeArrangeFolder(input), {
        onNone: () => Effect.succeed(notValid),
        onSome: ({ accountId, workspaceId, spaceId, folderId, after }) =>
          Effect.map(
            spaces.arrangeSpaceFolder(accountId, workspaceId, spaceId, folderId, after),
            encodedFolder,
          ),
      }),
  };
  return handlers;
});

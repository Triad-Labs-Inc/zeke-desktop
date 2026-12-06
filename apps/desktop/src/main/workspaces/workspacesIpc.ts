import {
  AccountId,
  WorkspaceId,
  WorkspaceName,
  WorkspacesView,
  type WorkspacesViewEncoded,
} from "@zeke/shared";
import { workspaceIconMaxBytes } from "@zeke/shared/workspaceIcons";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type WorkspacesChannel } from "../../ipc.ts";
import { handedFileOf } from "../attachments/attachmentsIpc.ts";
import { notices, Workspaces } from "./Workspaces.ts";

/**
 * The main process's answers to the window's workspace requests, without
 * Electron: `index.ts` registers each with `ipcMain.handle`, and tests call
 * them directly.
 *
 * The window is not trusted. Its arguments arrive as one object, whose
 * shape and every field are decoded before use; a bad one changes nothing.
 * Every answer is the encoded `WorkspacesView`.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeWorkspacesView = Schema.encodeSync(WorkspacesView);

// The name is decoded on its own, after the rest, so a name that is not
// valid can be told to the person.
const decodeCreate = Schema.decodeUnknownOption(
  Schema.Struct({ accountId: AccountId, name: Schema.String }),
);
const decodeRename = Schema.decodeUnknownOption(
  Schema.Struct({ accountId: AccountId, workspaceId: WorkspaceId, name: Schema.String }),
);
const decodeLinkPreviews = Schema.decodeUnknownOption(
  Schema.Struct({ accountId: AccountId, workspaceId: WorkspaceId, on: Schema.Boolean }),
);
const decodeIcon = Schema.decodeUnknownOption(
  Schema.Struct({
    accountId: AccountId,
    workspaceId: WorkspaceId,
    image: handedFileOf(workspaceIconMaxBytes),
  }),
);
const decodeSelect = Schema.decodeUnknownOption(
  Schema.Struct({ accountId: AccountId, workspaceId: WorkspaceId }),
);
const decodeSelectAccount = Schema.decodeUnknownOption(Schema.Struct({ accountId: AccountId }));
// Trims the spaces around the name, then checks its length and its characters.
const decodeName = Schema.decodeUnknownOption(WorkspaceName);

const refused = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

export type WorkspacesIpcHandlers = Record<
  WorkspacesChannel,
  (input: unknown) => Effect.Effect<WorkspacesViewEncoded>
>;

export const makeWorkspacesIpcHandlers = Effect.gen(function* () {
  const workspaces = yield* Workspaces;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(
      Effect.andThen(workspaces.view),
      // Every action reports its problems in the view, and the view holds
      // plain values, so a failure to encode it is a bug.
      Effect.map(encodeWorkspacesView),
    );

  const create = (input: unknown) => {
    const request = decodeCreate(input);
    if (Option.isNone(request)) {
      return refused("a create request");
    }
    const name = decodeName(request.value.name);
    return Option.isSome(name)
      ? workspaces.create(request.value.accountId, name.value)
      : workspaces.showNotice(notices.invalidName);
  };

  const rename = (input: unknown) => {
    const request = decodeRename(input);
    if (Option.isNone(request)) {
      return refused("a rename request");
    }
    const name = decodeName(request.value.name);
    return Option.isSome(name)
      ? workspaces.rename(request.value.accountId, request.value.workspaceId, name.value)
      : workspaces.showNotice(notices.invalidName);
  };

  const remove = (input: unknown) => {
    const request = decodeSelect(input);
    return Option.isSome(request)
      ? workspaces.delete(request.value.accountId, request.value.workspaceId)
      : refused("a delete request");
  };

  const setLinkPreviews = (input: unknown) => {
    const request = decodeLinkPreviews(input);
    return Option.isSome(request)
      ? workspaces.setLinkPreviews(
          request.value.accountId,
          request.value.workspaceId,
          request.value.on,
        )
      : refused("a link previews request");
  };

  const setIcon = (input: unknown) => {
    const request = decodeIcon(input);
    return Option.isSome(request)
      ? workspaces.setIcon(request.value.accountId, request.value.workspaceId, request.value.image)
      : refused("a workspace picture");
  };

  const removeIcon = (input: unknown) => {
    const request = decodeSelect(input);
    return Option.isSome(request)
      ? workspaces.removeIcon(request.value.accountId, request.value.workspaceId)
      : refused("a workspace picture removal");
  };

  const select = (input: unknown) => {
    const request = decodeSelect(input);
    return Option.isSome(request)
      ? workspaces.select(request.value.accountId, request.value.workspaceId)
      : refused("a selection");
  };

  const selectAccount = (input: unknown) => {
    const request = decodeSelectAccount(input);
    return Option.isSome(request)
      ? workspaces.selectAccount(request.value.accountId)
      : refused("an account selection");
  };

  const handlers: WorkspacesIpcHandlers = {
    [IpcChannel.getWorkspaces]: () => answer(Effect.void),
    [IpcChannel.refreshWorkspaces]: () => answer(workspaces.refresh),
    [IpcChannel.createWorkspace]: (input) => answer(create(input)),
    [IpcChannel.renameWorkspace]: (input) => answer(rename(input)),
    [IpcChannel.deleteWorkspace]: (input) => answer(remove(input)),
    [IpcChannel.setWorkspaceLinkPreviews]: (input) => answer(setLinkPreviews(input)),
    [IpcChannel.setWorkspaceIcon]: (input) => answer(setIcon(input)),
    [IpcChannel.removeWorkspaceIcon]: (input) => answer(removeIcon(input)),
    [IpcChannel.selectWorkspace]: (input) => answer(select(input)),
    [IpcChannel.selectAccount]: (input) => answer(selectAccount(input)),
  };
  return handlers;
});

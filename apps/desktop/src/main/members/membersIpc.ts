import {
  AccountId,
  CalendarDate,
  GrantableRole,
  InviteEmail,
  maxEmailInvitesPerBatch,
  MembersView,
  type MembersViewEncoded,
  WorkspaceId,
  SlackPersonId,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type MembersChannel } from "../../ipc.ts";
import { Members } from "./Members.ts";

/**
 * The main process's answers to the window's members and invite link
 * requests, without Electron: `index.ts` registers each with
 * `ipcMain.handle`, and tests call them directly.
 *
 * The window is not trusted. Its arguments arrive as one object, whose
 * shape and every field are decoded before use; a bad one changes nothing.
 * Every answer is the encoded `MembersView`.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeMembersView = Schema.encodeSync(MembersView);

/** The workspace an action is for: the one on screen, as the view names it. */
const onWorkspace = { accountId: AccountId, workspaceId: WorkspaceId };

/** A person's id: a Better Auth user id, like an account id. */
const UserId = AccountId;

const decodeWorkspace = Schema.decodeUnknownOption(Schema.Struct(onWorkspace));
const decodeChangeRole = Schema.decodeUnknownOption(
  Schema.Struct({ ...onWorkspace, userId: UserId, role: GrantableRole }),
);
const decodeAccessEnd = Schema.decodeUnknownOption(
  Schema.Struct({ ...onWorkspace, userId: UserId, endDay: Schema.NullOr(CalendarDate) }),
);
const decodeMember = Schema.decodeUnknownOption(Schema.Struct({ ...onWorkspace, userId: UserId }));
const onlyGuestEndDay = Schema.makeFilter<{
  readonly role: typeof GrantableRole.Type;
  readonly guestAccessEndDay: typeof CalendarDate.Type | null;
}>((request) =>
  request.role !== "guest" && request.guestAccessEndDay !== null
    ? "Only a guest invite can have an end date."
    : undefined,
);

const decodeCreateInvite = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onWorkspace,
    role: GrantableRole,
    guestAccessEndDay: Schema.NullOr(CalendarDate),
    slackPersonId: Schema.optionalKey(SlackPersonId),
  }).check(onlyGuestEndDay),
);
const decodeInvite = Schema.decodeUnknownOption(
  Schema.Struct({ ...onWorkspace, inviteId: Schema.String.check(Schema.isUUID()) }),
);
const decodeSendEmailInvites = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onWorkspace,
    emails: Schema.Array(InviteEmail).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(maxEmailInvitesPerBatch),
    ),
    role: GrantableRole,
    guestAccessEndDay: Schema.NullOr(CalendarDate),
  }).check(onlyGuestEndDay),
);
const SlackInviteRequestPerson = Schema.Struct({
  slackPersonId: SlackPersonId,
  role: GrantableRole,
  guestAccessEndDay: Schema.NullOr(CalendarDate),
}).check(onlyGuestEndDay);
const decodeSendSlackInvites = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onWorkspace,
    people: Schema.Array(SlackInviteRequestPerson).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(maxEmailInvitesPerBatch),
    ),
  }),
);

const refused = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

export type MembersIpcHandlers = Record<
  MembersChannel,
  (input: unknown) => Effect.Effect<MembersViewEncoded>
>;

export const makeMembersIpcHandlers = Effect.gen(function* () {
  const members = yield* Members;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(
      Effect.andThen(members.view),
      // Every action reports its problems in the view, and the view holds
      // plain values, so a failure to encode it is a bug.
      Effect.map(encodeMembersView),
    );

  /** Runs `act` with the decoded request, or logs a request that is not valid. */
  const withRequest =
    <A>(
      decode: (input: unknown) => Option.Option<A>,
      what: string,
      act: (request: A) => Effect.Effect<void>,
    ) =>
    (input: unknown) => {
      const request = decode(input);
      return answer(Option.isSome(request) ? act(request.value) : refused(what));
    };

  const handlers: MembersIpcHandlers = {
    [IpcChannel.getMembers]: () => answer(Effect.void),
    [IpcChannel.refreshMembers]: () => answer(members.refresh),
    [IpcChannel.changeMemberRole]: withRequest(decodeChangeRole, "a role change", (request) =>
      members.changeRole(request.accountId, request.workspaceId, request.userId, request.role),
    ),
    [IpcChannel.setGuestAccessEnd]: withRequest(decodeAccessEnd, "an end date", (request) =>
      members.setGuestAccessEnd(
        request.accountId,
        request.workspaceId,
        request.userId,
        request.endDay,
      ),
    ),
    [IpcChannel.removeMember]: withRequest(decodeMember, "a removal", (request) =>
      members.remove(request.accountId, request.workspaceId, request.userId),
    ),
    [IpcChannel.leaveWorkspace]: withRequest(decodeWorkspace, "a leave request", (request) =>
      members.leave(request.accountId, request.workspaceId),
    ),
    [IpcChannel.createInvite]: withRequest(decodeCreateInvite, "an invite request", (request) =>
      members.createInvite(
        request.accountId,
        request.workspaceId,
        request.role,
        request.guestAccessEndDay,
        request.slackPersonId ?? null,
      ),
    ),
    [IpcChannel.sendEmailInvites]: withRequest(
      decodeSendEmailInvites,
      "an email invite request",
      (request) =>
        members.sendEmailInvites(
          request.accountId,
          request.workspaceId,
          request.emails,
          request.role,
          request.guestAccessEndDay,
        ),
    ),
    [IpcChannel.sendSlackInvites]: withRequest(
      decodeSendSlackInvites,
      "a Slack invite request",
      (request) => members.sendSlackInvites(request.accountId, request.workspaceId, request.people),
    ),
    [IpcChannel.resendInvite]: withRequest(decodeInvite, "a resend request", (request) =>
      members.resendInvite(request.accountId, request.workspaceId, request.inviteId),
    ),
    [IpcChannel.regenerateInvite]: withRequest(decodeInvite, "a regenerate request", (request) =>
      members.regenerateInvite(request.accountId, request.workspaceId, request.inviteId),
    ),
    [IpcChannel.revokeInvite]: withRequest(decodeInvite, "a revoke request", (request) =>
      members.revokeInvite(request.accountId, request.workspaceId, request.inviteId),
    ),
    [IpcChannel.copyInviteLink]: withRequest(decodeWorkspace, "a copy request", (request) =>
      members.copyInviteLink(request.accountId, request.workspaceId),
    ),
    [IpcChannel.dismissInviteLink]: withRequest(decodeWorkspace, "a dismiss request", (request) =>
      members.dismissInviteLink(request.accountId, request.workspaceId),
    ),
  };
  return handlers;
});

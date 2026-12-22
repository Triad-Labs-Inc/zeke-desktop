import {
  AnalyticsPreference,
  analyticsPreferencePath,
  AcceptedInvite,
  acceptInvitePath,
  AccountId,
  ChangeMemberRequest,
  Channel,
  channelMessageRetentionEstimatePath,
  channelMessageRetentionPath,
  CreatedInvite,
  CreateInviteRequest,
  CurrentUser,
  currentUserPath,
  CustomEmojiAdded,
  customEmojiImagePath,
  CustomEmojiList,
  CustomEmojiRemoved,
  desktopCodeExchangePath,
  EmailInvitesSent,
  type GrantableRole,
  InviteList,
  InvitePreview,
  invitePreviewPath,
  InviteResent,
  leaveWorkspacePath,
  LiveChecked,
  liveCheckPath,
  Member,
  MemberList,
  MessageRetentionEstimate,
  NotificationSettings,
  notificationSettingsPath,
  NotSignedIn,
  SaveNotificationSettingsRequest,
  SendEmailInvitesRequest,
  SendSlackInvitesRequest,
  signOutPath,
  SlackInvitesSent,
  Workspace,
  workspaceEmailInvitesPath,
  workspaceEmojiAddPath,
  workspaceEmojiItemPath,
  workspaceEmojiPath,
  workspaceInvitePath,
  workspaceInviteRegeneratePath,
  workspaceInviteResendPath,
  workspaceInvitesPath,
  workspaceLinkPreviewsPath,
  WorkspaceList,
  workspaceMemberPath,
  workspaceMembersPath,
  workspaceMessageRetentionEstimatePath,
  workspaceMessageRetentionPath,
  workspacePath,
  workspaceSlackInvitesPath,
  workspacesPath,
  WorkspaceStorage,
  workspaceStoragePath,
} from "@zeke/shared";
import type { RetentionChoice } from "@zeke/shared/messageRetention";
import { workspaceIconPath } from "@zeke/shared/workspaceIcons";
import { type DateTime, Effect, Schema } from "effect";
import type { SignInCodeContents } from "../accounts/signInCode.ts";
import {
  customEmojiImageRefused,
  customEmojiLimitReached,
  customEmojiNameTaken,
  customEmojiNotFound,
  emailInvitesDisabled,
  emailInviteSendFailed,
  noSuchChannel,
  noSuchInvite,
  noSuchMember,
  noSuchWorkspace,
  noWorkspaceIcon,
  notAllowedOrInvalid,
  slackPersonNotFound,
  tooManyEmailInvites,
  withEmojiDetails,
  withIconReason,
  workspaceIconRefused,
} from "../serverRefusals.ts";
import {
  bearer,
  bodylessJsonRequest,
  bytesRequest,
  emailInvitesTimeout,
  encodeBody,
  fileStepTimeout,
  jsonRequest,
  type ServerApiTransport,
  unexpectedAnswer,
} from "./transport.ts";
import {
  type AcceptInviteFailure,
  type AccountSettingsCallFailure,
  type ChannelsCallFailure,
  type CustomEmojiCallFailure,
  type CustomEmojiImageReadFailure,
  type FileBody,
  type InvitePreviewFailure,
  type MembersCallFailure,
  type NewEmailInvites,
  type NewInvite,
  type NewSession,
  type NewSlackInvite,
  ServerUnreachable,
  SignInCodeRejected,
  type WorkspaceCallFailure,
  type WorkspaceIconCallFailure,
  type WorkspaceIconReadFailure,
} from "./types.ts";

/**
 * Better Auth's answer from the code exchange. Better Auth writes it, not
 * our server code, so there is no shared Schema to import; unknown fields
 * are ignored.
 */
const NewSessionAnswer = Schema.Struct({
  token: Schema.String.check(Schema.isMinLength(1)),
  // The id the accounts file keeps; one it would refuse later is refused now.
  user: Schema.Struct({ id: AccountId, name: Schema.String, email: Schema.String }),
});

const decodeNewSession = Schema.decodeUnknownEffect(NewSessionAnswer);
const decodeCurrentUser = Schema.decodeUnknownEffect(CurrentUser);
const decodeWorkspaceList = Schema.decodeUnknownEffect(WorkspaceList);
const decodeWorkspace = Schema.decodeUnknownEffect(Workspace);
const decodeChannel = Schema.decodeUnknownEffect(Channel);
const decodeMember = Schema.decodeUnknownEffect(Member);
const decodeMemberList = Schema.decodeUnknownEffect(MemberList);
const decodeInviteList = Schema.decodeUnknownEffect(InviteList);
const decodeCreatedInvite = Schema.decodeUnknownEffect(CreatedInvite);
const decodeEmailInvitesSent = Schema.decodeUnknownEffect(EmailInvitesSent);
const decodeSlackInvitesSent = Schema.decodeUnknownEffect(SlackInvitesSent);
const decodeInviteResent = Schema.decodeUnknownEffect(InviteResent);
const decodeInvitePreview = Schema.decodeUnknownEffect(InvitePreview);
const decodeAcceptedInvite = Schema.decodeUnknownEffect(AcceptedInvite);
const encodeChangeMember = Schema.encodeEffect(ChangeMemberRequest);
const encodeCreateInvite = Schema.encodeEffect(CreateInviteRequest);
const encodeSendEmailInvites = Schema.encodeEffect(SendEmailInvitesRequest);
const encodeSendSlackInvites = Schema.encodeEffect(SendSlackInvitesRequest);
const decodeAnalyticsPreference = (body: unknown) =>
  Effect.map(
    Schema.decodeUnknownEffect(AnalyticsPreference)(body),
    (preference) => preference.enabled,
  );
const decodeNotificationSettings = Schema.decodeUnknownEffect(NotificationSettings);
const encodeSaveNotificationSettings = Schema.encodeEffect(SaveNotificationSettingsRequest);
const decodeLiveChecked = Schema.decodeUnknownEffect(LiveChecked);
const decodeWorkspaceStorage = Schema.decodeUnknownEffect(WorkspaceStorage);
const decodeRetentionEstimate = Schema.decodeUnknownEffect(MessageRetentionEstimate);
const decodeCustomEmojiList = Schema.decodeUnknownEffect(CustomEmojiList);
const decodeCustomEmojiAdded = Schema.decodeUnknownEffect(CustomEmojiAdded);
const decodeCustomEmojiRemoved = Schema.decodeUnknownEffect(CustomEmojiRemoved);

export interface WorkspacesApi {
  /**
   * Exchanges a sign-in code and the PKCE verifier of the sign-in that
   * asked for it, at `POST /api/auth/electron/token`, for a new session.
   */
  exchangeCode(
    code: SignInCodeContents,
    codeVerifier: string,
  ): Effect.Effect<NewSession, SignInCodeRejected | ServerUnreachable>;

  /** Who the token belongs to, from `GET /api/me`. */
  currentUser(token: string): Effect.Effect<CurrentUser, NotSignedIn | ServerUnreachable>;

  /** Ends the token's session on the server. Other sessions stay valid. */
  signOut(token: string): Effect.Effect<void, ServerUnreachable>;

  /** The token's person's workspaces, from `GET /api/workspaces`. */
  listWorkspaces(token: string): Effect.Effect<WorkspaceList, WorkspaceCallFailure>;

  /** Creates a workspace owned by the token's person, at `POST /api/workspaces`. */
  createWorkspace(token: string, name: string): Effect.Effect<Workspace, WorkspaceCallFailure>;

  /** Renames a workspace, at `PATCH /api/workspaces/<id>`. Owners only. */
  renameWorkspace(
    token: string,
    workspaceId: string,
    name: string,
  ): Effect.Effect<Workspace, WorkspaceCallFailure>;

  /** Permanently deletes a workspace, at `DELETE /api/workspaces/<id>`. Owners and admins only. */
  deleteWorkspace(
    token: string,
    workspaceId: string,
  ): Effect.Effect<WorkspaceList, WorkspaceCallFailure>;

  /**
   * Turns the workspace's "Show link previews" on or off, at `PUT
   * …/link-previews` with `{ "on": … }`, answered with the workspace.
   * Owners and admins only (403 `WorkspaceActionNotAllowed`).
   */
  setWorkspaceLinkPreviews(
    token: string,
    workspaceId: string,
    on: boolean,
  ): Effect.Effect<Workspace, WorkspaceCallFailure>;

  /**
   * Replaces the workspace's picture with `bytes` (checked first by
   * `workspaceIconOf`), at `PUT …/icon`, answered with the workspace.
   * Owners and admins only (403 `WorkspaceActionNotAllowed`).
   */
  setWorkspaceIcon(
    token: string,
    workspaceId: string,
    bytes: Uint8Array,
  ): Effect.Effect<Workspace, WorkspaceIconCallFailure>;

  /** Removes the workspace's picture, at `DELETE …/icon`, answered with the workspace. */
  deleteWorkspaceIcon(
    token: string,
    workspaceId: string,
  ): Effect.Effect<Workspace, WorkspaceCallFailure>;

  /**
   * Starts reading the workspace's picture at `version`, at
   * `GET …/icon?v=`, as `readFile` does: the answer's headers, the body
   * still to read.
   */
  readWorkspaceIcon(
    token: string,
    workspaceId: string,
    version: number,
  ): Effect.Effect<FileBody, WorkspaceIconReadFailure>;

  /** Everyone in the workspace, from `GET /api/workspaces/<id>/members`. */
  listMembers(token: string, workspaceId: string): Effect.Effect<MemberList, MembersCallFailure>;

  /** Changes a person's role, at `PATCH …/members/<userId>` with `{ "role": … }`. */
  changeMemberRole(
    token: string,
    workspaceId: string,
    userId: string,
    role: GrantableRole,
  ): Effect.Effect<Member, MembersCallFailure>;

  /**
   * Sets, or with `null` clears, when a guest's access ends, at
   * `PATCH …/members/<userId>` with `{ "accessEndsAt": … }`.
   */
  setGuestAccessEnd(
    token: string,
    workspaceId: string,
    userId: string,
    accessEndsAt: DateTime.Utc | null,
  ): Effect.Effect<Member, MembersCallFailure>;

  /** Removes a person, at `DELETE …/members/<userId>`; answers the list without them. */
  removeMember(
    token: string,
    workspaceId: string,
    userId: string,
  ): Effect.Effect<MemberList, MembersCallFailure>;

  /**
   * The token's person leaves the workspace, at `POST …/leave`; answers
   * their workspaces without it.
   */
  leaveWorkspace(
    token: string,
    workspaceId: string,
  ): Effect.Effect<WorkspaceList, MembersCallFailure>;

  /** The live invite links, from `GET /api/workspaces/<id>/invites`. */
  listInvites(token: string, workspaceId: string): Effect.Effect<InviteList, MembersCallFailure>;

  /** Creates an invite link, at `POST …/invites`; the answer holds the whole link. */
  createInvite(
    token: string,
    workspaceId: string,
    invite: NewInvite,
  ): Effect.Effect<CreatedInvite, MembersCallFailure>;

  /** Revokes an invite link, at `DELETE …/invites/<id>`; answers the live links left. */
  revokeInvite(
    token: string,
    workspaceId: string,
    inviteId: string,
  ): Effect.Effect<InviteList, MembersCallFailure>;

  /** Sends single-use email invites, at `POST …/invites/email`. */
  sendEmailInvites(
    token: string,
    workspaceId: string,
    input: NewEmailInvites,
  ): Effect.Effect<EmailInvitesSent, MembersCallFailure>;

  /** Sends single-use email invites to Slack roster people, at `POST …/invites/slack`. */
  sendSlackInvites(
    token: string,
    workspaceId: string,
    people: ReadonlyArray<NewSlackInvite>,
  ): Effect.Effect<SlackInvitesSent, MembersCallFailure>;

  /**
   * Swaps a live copyable link for a fresh one in one write, at
   * `POST …/invites/<id>/regenerate`; answers the new link, as creating does.
   */
  regenerateInvite(
    token: string,
    workspaceId: string,
    inviteId: string,
  ): Effect.Effect<CreatedInvite, MembersCallFailure>;

  /** Manually resends a live email invite, at `POST …/invites/<id>/resend`. */
  resendInvite(
    token: string,
    workspaceId: string,
    inviteId: string,
  ): Effect.Effect<InviteResent, MembersCallFailure>;

  /**
   * The token's person's notification settings, from
   * `GET /api/me/notification-settings`: the defaults when they never
   * saved any.
   */
  notificationSettings(
    token: string,
  ): Effect.Effect<NotificationSettings, AccountSettingsCallFailure>;

  /**
   * Saves the token's person's notification settings, whole, at
   * `PUT /api/me/notification-settings`, and answers what was saved.
   */
  saveNotificationSettings(
    token: string,
    settings: SaveNotificationSettingsRequest,
  ): Effect.Effect<NotificationSettings, AccountSettingsCallFailure>;

  /**
   * Whether the server may record product analytics about the token's
   * person, from `GET /api/me/analytics-preference`.
   */
  analyticsPreference(token: string): Effect.Effect<boolean, AccountSettingsCallFailure>;

  /** Saves it, at `PUT /api/me/analytics-preference`, and answers what was saved. */
  saveAnalyticsPreference(
    token: string,
    enabled: boolean,
  ): Effect.Effect<boolean, AccountSettingsCallFailure>;

  /**
   * Checks the live connection again, at `POST …/live/check`: the server
   * reads the person's channels and role again and hands them to the
   * workspace's room, which keeps the connections of this session open
   * (`liveCheckPath`). A 404 tagged `WorkspaceNotFound` means the person
   * is no longer in the workspace.
   */
  checkLive(token: string, workspaceId: string): Effect.Effect<LiveChecked, WorkspaceCallFailure>;

  /**
   * How much of the workspace's file storage its files hold, from
   * `GET …/storage`: owners and admins only (`WorkspaceActionNotAllowed`
   * for anyone else).
   */
  getWorkspaceStorage(
    token: string,
    workspaceId: string,
  ): Effect.Effect<WorkspaceStorage, WorkspaceCallFailure>;

  /**
   * Sets how long the workspace keeps its messages ("Keep messages"), at
   * `PUT …/message-retention`: owners and admins only. Answers the
   * workspace.
   */
  setWorkspaceMessageRetention(
    token: string,
    workspaceId: string,
    keep: RetentionChoice,
  ): Effect.Effect<Workspace, WorkspaceCallFailure>;

  /**
   * Sets a channel's own choice of how long it keeps messages, or `null`
   * to follow the workspace, at `PUT …/channels/<id>/message-retention`:
   * owners and admins only. Answers the channel.
   */
  setChannelMessageRetention(
    token: string,
    workspaceId: string,
    channelId: string,
    keep: RetentionChoice | null,
  ): Effect.Effect<Channel, ChannelsCallFailure>;

  /**
   * What `keep` would delete now, from `GET …/message-retention/estimate`
   * of the workspace, or of the channel `channelId` when it is given.
   */
  estimateMessageRetention(
    token: string,
    workspaceId: string,
    channelId: string | null,
    keep: RetentionChoice,
  ): Effect.Effect<MessageRetentionEstimate, ChannelsCallFailure>;

  /** The workspace's custom emoji, from `GET …/emoji`. */
  listCustomEmoji(
    token: string,
    workspaceId: string,
  ): Effect.Effect<CustomEmojiList, CustomEmojiCallFailure>;

  /**
   * Adds a custom emoji named `name` with the image `bytes`, at
   * `POST …/emoji?name=`, its body the raw bytes.
   */
  addCustomEmoji(
    token: string,
    workspaceId: string,
    name: string,
    bytes: Uint8Array,
  ): Effect.Effect<CustomEmojiAdded, CustomEmojiCallFailure>;

  /** Removes a custom emoji, at `DELETE …/emoji/<id>`. */
  removeCustomEmoji(
    token: string,
    workspaceId: string,
    emojiId: string,
  ): Effect.Effect<CustomEmojiRemoved, CustomEmojiCallFailure>;

  /**
   * Starts reading a custom emoji's image, at `GET …/emoji/<id>/image`,
   * as `readFile` does: the answer's headers, the body still to read.
   */
  readCustomEmojiImage(
    token: string,
    workspaceId: string,
    emojiId: string,
  ): Effect.Effect<FileBody, CustomEmojiImageReadFailure>;

  /** What an invite code is for, from `POST /api/invites/preview`. No token. */
  previewInvite(code: string): Effect.Effect<InvitePreview, InvitePreviewFailure>;

  /** The token's person joins with an invite code, at `POST /api/invites/accept`. */
  acceptInvite(token: string, code: string): Effect.Effect<AcceptedInvite, AcceptInviteFailure>;
}

export const makeWorkspacesApi = ({
  send,
  sendReadingRefusals,
  openFileBody,
  sendAccountRequest,
  sendForInviteCode,
}: ServerApiTransport): WorkspacesApi => {
  const changeMember = (
    token: string,
    workspaceId: string,
    userId: string,
    change: ChangeMemberRequest,
  ) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeChangeMember(change));
      return yield* sendReadingRefusals(
        workspaceMemberPath(workspaceId, userId),
        jsonRequest("PATCH", body, bearer(token)),
        [noSuchWorkspace, noSuchMember],
        decodeMember,
      );
    });

  return {
    exchangeCode: (code, codeVerifier) =>
      Effect.gen(function* () {
        // The exact body the server's Electron plugin reads, and that its
        // own client sends: the identifier inside the code, the state, and
        // the verifier.
        const { status, body } = yield* send(
          desktopCodeExchangePath,
          jsonRequest(
            "POST",
            JSON.stringify({
              token: code.identifier,
              state: code.state,
              code_verifier: codeVerifier,
            }),
          ),
        );
        if (status === 404) {
          return yield* new SignInCodeRejected({ reason: "spent-or-expired" });
        }
        if (status === 400) {
          return yield* new SignInCodeRejected({ reason: "mismatch" });
        }
        if (status === 503) {
          return yield* new ServerUnreachable({ reason: "unavailable" });
        }
        if (status !== 200) {
          return yield* unexpectedAnswer;
        }
        return yield* decodeNewSession(body).pipe(Effect.mapError(() => unexpectedAnswer));
      }),

    currentUser: (token) =>
      Effect.gen(function* () {
        const { status, body } = yield* send(currentUserPath, {
          method: "GET",
          headers: bearer(token),
        });
        // 401 is the only answer that says the token is dead. Every other
        // failure says nothing about it (see `Auth.currentUser` on the
        // server).
        if (status === 401) {
          return yield* new NotSignedIn({ message: "Sign in to continue." });
        }
        if (status === 503) {
          return yield* new ServerUnreachable({ reason: "unavailable" });
        }
        if (status !== 200) {
          return yield* unexpectedAnswer;
        }
        return yield* decodeCurrentUser(body).pipe(Effect.mapError(() => unexpectedAnswer));
      }),

    signOut: (token) =>
      send(signOutPath, jsonRequest("POST", "{}", bearer(token))).pipe(
        Effect.flatMap(({ status }) => {
          // 401: the session had already ended, which is what we wanted.
          // Known limit: Better Auth answers 200 even when deleting the
          // session failed in its database. The app forgets the token either
          // way, so this computer cannot use it again; the session then ends
          // when it expires.
          if (status === 200 || status === 401) {
            return Effect.void;
          }
          return Effect.fail(
            new ServerUnreachable({ reason: status === 503 ? "unavailable" : "unexpected-answer" }),
          );
        }),
      ),

    listWorkspaces: (token) =>
      sendReadingRefusals(
        workspacesPath,
        { method: "GET", headers: bearer(token) },
        [],
        decodeWorkspaceList,
      ),

    createWorkspace: (token, name) =>
      sendReadingRefusals(
        workspacesPath,
        jsonRequest("POST", JSON.stringify({ name }), bearer(token)),
        [],
        decodeWorkspace,
      ),

    renameWorkspace: (token, workspaceId, name) =>
      sendReadingRefusals(
        workspacePath(workspaceId),
        jsonRequest("PATCH", JSON.stringify({ name }), bearer(token)),
        [noSuchWorkspace],
        decodeWorkspace,
      ),

    deleteWorkspace: (token, workspaceId) =>
      sendReadingRefusals(
        workspacePath(workspaceId),
        bodylessJsonRequest("DELETE", bearer(token)),
        [noSuchWorkspace],
        decodeWorkspaceList,
      ),

    setWorkspaceLinkPreviews: (token, workspaceId, on) =>
      sendReadingRefusals(
        workspaceLinkPreviewsPath(workspaceId),
        jsonRequest("PUT", JSON.stringify({ on }), bearer(token)),
        [noSuchWorkspace],
        decodeWorkspace,
      ),

    setWorkspaceIcon: (token, workspaceId, bytes) =>
      sendReadingRefusals(
        workspaceIconPath(workspaceId),
        bytesRequest(bytes, bearer(token), fileStepTimeout),
        [noSuchWorkspace, workspaceIconRefused],
        decodeWorkspace,
        withIconReason,
      ),

    deleteWorkspaceIcon: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceIconPath(workspaceId),
        bodylessJsonRequest("DELETE", bearer(token)),
        [noSuchWorkspace],
        decodeWorkspace,
      ),

    readWorkspaceIcon: (token, workspaceId, version) =>
      openFileBody(workspaceIconPath(workspaceId, version), token, [
        ...notAllowedOrInvalid,
        noSuchWorkspace,
        noWorkspaceIcon,
      ]),

    listMembers: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceMembersPath(workspaceId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeMemberList,
      ),

    // Exactly one key in each body: the server refuses a change of both.
    changeMemberRole: (token, workspaceId, userId, role) =>
      changeMember(token, workspaceId, userId, { role }),

    setGuestAccessEnd: (token, workspaceId, userId, accessEndsAt) =>
      changeMember(token, workspaceId, userId, { accessEndsAt }),

    removeMember: (token, workspaceId, userId) =>
      sendReadingRefusals(
        workspaceMemberPath(workspaceId, userId),
        bodylessJsonRequest("DELETE", bearer(token)),
        [noSuchWorkspace, noSuchMember],
        decodeMemberList,
      ),

    leaveWorkspace: (token, workspaceId) =>
      sendReadingRefusals(
        leaveWorkspacePath(workspaceId),
        bodylessJsonRequest("POST", bearer(token)),
        [noSuchWorkspace],
        decodeWorkspaceList,
      ),

    listInvites: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceInvitesPath(workspaceId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeInviteList,
      ),

    createInvite: (token, workspaceId, invite) =>
      Effect.gen(function* () {
        // The end date's key is left out of a link that has none.
        const body = yield* encodeBody(
          encodeCreateInvite({
            role: invite.role,
            ...(invite.guestAccessEndsAt === null
              ? {}
              : { guestAccessEndsAt: invite.guestAccessEndsAt }),
            ...(invite.slackPersonId == null ? {} : { slackPersonId: invite.slackPersonId }),
          }),
        );
        return yield* sendReadingRefusals(
          workspaceInvitesPath(workspaceId),
          jsonRequest("POST", body, bearer(token)),
          // A link for a Slack person no longer of the Members tab.
          [noSuchWorkspace, slackPersonNotFound],
          decodeCreatedInvite,
        );
      }),

    revokeInvite: (token, workspaceId, inviteId) =>
      sendReadingRefusals(
        workspaceInvitePath(workspaceId, inviteId),
        bodylessJsonRequest("DELETE", bearer(token)),
        [noSuchWorkspace, noSuchInvite],
        decodeInviteList,
      ),

    sendEmailInvites: (token, workspaceId, input) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(
          encodeSendEmailInvites({
            emails: input.emails,
            role: input.role,
            ...(input.guestAccessEndsAt === null
              ? {}
              : { guestAccessEndsAt: input.guestAccessEndsAt }),
          }),
        );
        return yield* sendReadingRefusals(
          workspaceEmailInvitesPath(workspaceId),
          { ...jsonRequest("POST", body, bearer(token)), timeout: emailInvitesTimeout },
          [noSuchWorkspace, emailInvitesDisabled, tooManyEmailInvites],
          decodeEmailInvitesSent,
        );
      }),

    sendSlackInvites: (token, workspaceId, people) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(
          encodeSendSlackInvites({
            people: people.map((person) => ({
              slackPersonId: person.slackPersonId,
              role: person.role,
              ...(person.guestAccessEndsAt === null
                ? {}
                : { guestAccessEndsAt: person.guestAccessEndsAt }),
            })),
          }),
        );
        return yield* sendReadingRefusals(
          workspaceSlackInvitesPath(workspaceId),
          { ...jsonRequest("POST", body, bearer(token)), timeout: emailInvitesTimeout },
          [noSuchWorkspace, slackPersonNotFound, emailInvitesDisabled, tooManyEmailInvites],
          decodeSlackInvitesSent,
        );
      }),

    regenerateInvite: (token, workspaceId, inviteId) =>
      sendReadingRefusals(
        workspaceInviteRegeneratePath(workspaceId, inviteId),
        bodylessJsonRequest("POST", bearer(token)),
        [noSuchWorkspace, noSuchInvite],
        decodeCreatedInvite,
      ),

    resendInvite: (token, workspaceId, inviteId) =>
      sendReadingRefusals(
        workspaceInviteResendPath(workspaceId, inviteId),
        bodylessJsonRequest("POST", bearer(token)),
        [
          noSuchWorkspace,
          noSuchInvite,
          emailInvitesDisabled,
          tooManyEmailInvites,
          emailInviteSendFailed,
        ],
        decodeInviteResent,
      ),

    notificationSettings: (token) =>
      sendAccountRequest(
        notificationSettingsPath,
        { method: "GET", headers: bearer(token) },
        decodeNotificationSettings,
      ),

    saveNotificationSettings: (token, settings) =>
      Effect.gen(function* () {
        const body = yield* encodeBody(encodeSaveNotificationSettings(settings));
        return yield* sendAccountRequest(
          notificationSettingsPath,
          jsonRequest("PUT", body, bearer(token)),
          decodeNotificationSettings,
        );
      }),

    analyticsPreference: (token) =>
      sendAccountRequest(
        analyticsPreferencePath,
        { method: "GET", headers: bearer(token) },
        decodeAnalyticsPreference,
      ),

    saveAnalyticsPreference: (token, enabled) =>
      sendAccountRequest(
        analyticsPreferencePath,
        jsonRequest("PUT", JSON.stringify({ enabled }), bearer(token)),
        decodeAnalyticsPreference,
      ),

    checkLive: (token, workspaceId) =>
      sendReadingRefusals(
        liveCheckPath(workspaceId),
        bodylessJsonRequest("POST", bearer(token)),
        [noSuchWorkspace],
        decodeLiveChecked,
      ),

    getWorkspaceStorage: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceStoragePath(workspaceId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeWorkspaceStorage,
      ),

    setWorkspaceMessageRetention: (token, workspaceId, keep) =>
      sendReadingRefusals(
        workspaceMessageRetentionPath(workspaceId),
        jsonRequest("PUT", JSON.stringify({ keep }), bearer(token)),
        [noSuchWorkspace],
        decodeWorkspace,
      ),

    setChannelMessageRetention: (token, workspaceId, channelId, keep) =>
      sendReadingRefusals(
        channelMessageRetentionPath(workspaceId, channelId),
        jsonRequest("PUT", JSON.stringify({ keep }), bearer(token)),
        [noSuchWorkspace, noSuchChannel],
        decodeChannel,
      ),

    estimateMessageRetention: (token, workspaceId, channelId, keep) =>
      sendReadingRefusals(
        channelId === null
          ? workspaceMessageRetentionEstimatePath(workspaceId, keep)
          : channelMessageRetentionEstimatePath(workspaceId, channelId, keep),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace, noSuchChannel],
        decodeRetentionEstimate,
      ),

    listCustomEmoji: (token, workspaceId) =>
      sendReadingRefusals(
        workspaceEmojiPath(workspaceId),
        { method: "GET", headers: bearer(token) },
        [noSuchWorkspace],
        decodeCustomEmojiList,
      ),

    addCustomEmoji: (token, workspaceId, name, bytes) =>
      sendReadingRefusals(
        workspaceEmojiAddPath(workspaceId, name),
        {
          method: "POST",
          headers: { "content-type": "application/octet-stream", ...bearer(token) },
          body: bytes,
          timeout: "30 seconds",
        },
        [noSuchWorkspace, customEmojiNameTaken, customEmojiLimitReached, customEmojiImageRefused],
        decodeCustomEmojiAdded,
        withEmojiDetails,
      ),

    removeCustomEmoji: (token, workspaceId, emojiId) =>
      sendReadingRefusals(
        workspaceEmojiItemPath(workspaceId, emojiId),
        bodylessJsonRequest("DELETE", bearer(token)),
        [noSuchWorkspace, customEmojiNotFound],
        decodeCustomEmojiRemoved,
      ),

    readCustomEmojiImage: (token, workspaceId, emojiId) =>
      openFileBody(customEmojiImagePath(workspaceId, emojiId), token, [
        ...notAllowedOrInvalid,
        noSuchWorkspace,
        customEmojiNotFound,
      ]),

    previewInvite: (code) =>
      sendForInviteCode(invitePreviewPath, code, {}, decodeInvitePreview).pipe(
        // The preview needs no sign-in, so a 401 from it makes no sense.
        Effect.catchTag("NotSignedIn", () => Effect.fail(unexpectedAnswer)),
      ),

    acceptInvite: (token, code) =>
      sendForInviteCode(acceptInvitePath, code, bearer(token), decodeAcceptedInvite),
  };
};

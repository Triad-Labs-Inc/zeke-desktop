import {
  addChannelMember,
  type ChannelAccess,
  type ChannelDetailsChange,
  type ChannelMemberDetails,
  type ChannelOfMember,
  type ChannelSlackPeoplePage,
  createChannel,
  type Database,
  estimateChannelRetention,
  findChannelAccess,
  findChannelAccessForUser,
  joinChannel,
  leaveChannel,
  listChannelMembers,
  type ListChannelSlackPeopleOptions,
  type ChannelCompaniesDetails,
  listChannelCompanies,
  listChannelSlackPeople,
  listChannelsOf,
  listPublicChannels,
  removeChannelMember,
  renameChannel,
  type RetentionEstimate,
  setChannelArchived,
  setChannelDescription,
  setChannelFavorite,
  setChannelMessageRetention,
  type WorkspaceMember,
} from "@zeke/db";
import {
  ChannelNameTaken,
  ChannelNotFound,
  type ChannelVisibility,
  MemberNotFound,
  syncedChannelArchiveRefusal,
  WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  type WorkspacesUnavailable,
} from "@zeke/shared/Server";
import type { RetentionChoice } from "@zeke/shared/messageRetention";
import { Context, Effect } from "effect";
import type { SignedInUser } from "./Auth.ts";
import { memberNotFound } from "./Members.ts";
import {
  databaseFailures,
  runOn,
  workspaceActionNotAllowed,
  workspaceNotFound,
  workspacesUnavailable,
  writeFailures,
} from "./Workspaces.ts";

/**
 * The one answer for a channel the person may not see: one that does not
 * exist, an id that is not a uuid, a channel of another workspace, and a
 * private channel they are not in. Every such answer is this value, so the
 * bodies are identical byte for byte.
 */
export const channelNotFound = new ChannelNotFound({
  message: "This channel does not exist, or you cannot see it.",
});

const channelNameTaken = new ChannelNameTaken({
  message: "Another channel in this workspace already has this name.",
});

const joinChannelToFavorite = new WorkspaceActionNotAllowed({
  message: "Join this channel before you add it to your favorites.",
});

/** The answer to archiving a channel with an active Slack link (`ChannelSyncedWithSlack`). */
const syncedChannelNotArchived = new WorkspaceActionNotAllowed({
  message: syncedChannelArchiveRefusal,
});

const notInChannel = new MemberNotFound({
  message: "This person is not in this channel.",
});

/**
 * {@link writeFailures} plus the channel check's own answer, for every call
 * that takes a `ChannelAccess`: a channel the person can no longer see is
 * 404 `ChannelNotFound`, and a person no longer in the workspace is 404
 * `WorkspaceNotFound`, which tells the desktop app to drop the workspace.
 * `Messages.ts` uses them too.
 */
export const channelFailures = {
  ...writeFailures,
  NoChannelAccess: () => Effect.fail(channelNotFound),
};

/** The ways a write to one channel can fail. */
export type ChannelWriteFailure =
  ChannelNotFound | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable;

/**
 * Channels and the people in them. The routes in `channelRoutes.ts` use this
 * service after `Workspaces.memberOf`; `Server.ts` picks the
 * implementation, and tests provide their own.
 *
 * {@link Channels.accessTo} is the channel check on the server: every route
 * that names a channel gets its `ChannelAccess` from it, the message routes
 * included. The rules are in `@zeke/shared/workspacePermissions`,
 * and `@zeke/db` asks them inside each write.
 */
export class Channels extends Context.Service<
  Channels,
  {
    /**
     * Checks that the signed-in person is an active member of `rawWorkspaceId`
     * and may see `rawChannelId`, in a single database query. Fails with
     * `WorkspaceNotFound` before `ChannelNotFound`, matching `Workspaces.memberOf`
     * followed by `Channels.accessTo`.
     */
    readonly accessForUser: (
      user: SignedInUser,
      rawWorkspaceId: string,
      rawChannelId: string,
    ) => Effect.Effect<
      { readonly member: WorkspaceMember; readonly access: ChannelAccess },
      ChannelNotFound | WorkspaceNotFound | WorkspacesUnavailable
    >;

    /**
     * Checks that the member may see the channel `rawChannelId` names, the
     * id exactly as the request path gave it. Fails with `ChannelNotFound`
     * for every channel they may not see, and with `WorkspaceNotFound` when
     * they are no longer a member of the workspace.
     */
    readonly accessTo: (
      member: WorkspaceMember,
      rawChannelId: string,
    ) => Effect.Effect<ChannelAccess, ChannelNotFound | WorkspaceNotFound | WorkspacesUnavailable>;

    /** The channels the member is in, "general" first. */
    readonly list: (
      member: WorkspaceMember,
    ) => Effect.Effect<ReadonlyArray<ChannelOfMember>, WorkspacesUnavailable>;

    /** Every public channel of the workspace, to browse. Not for guests. */
    readonly listPublic: (
      member: WorkspaceMember,
    ) => Effect.Effect<
      ReadonlyArray<ChannelOfMember>,
      WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /** Creates a channel with the member in it, with its description if any. */
    readonly create: (
      member: WorkspaceMember,
      input: {
        readonly name: string;
        readonly visibility: ChannelVisibility;
        readonly description?: string | null;
      },
    ) => Effect.Effect<
      ChannelOfMember,
      WorkspaceNotFound | WorkspaceActionNotAllowed | ChannelNameTaken | WorkspacesUnavailable
    >;

    /** Renames the channel. */
    readonly rename: (
      access: ChannelAccess,
      name: string,
    ) => Effect.Effect<ChannelOfMember, ChannelWriteFailure | ChannelNameTaken>;

    /**
     * Sets the channel's description (`null` or blank: none); whoever runs
     * the channel, never in an archived one. `changed` says whether it moved.
     */
    readonly setDescription: (
      access: ChannelAccess,
      description: string | null,
    ) => Effect.Effect<ChannelDetailsChange, ChannelWriteFailure>;

    /**
     * Archives the channel or brings it back; whoever runs it, never
     * "general" or a channel synced with Slack. `changed` says whether it
     * moved.
     */
    readonly setArchived: (
      access: ChannelAccess,
      archived: boolean,
    ) => Effect.Effect<ChannelDetailsChange, ChannelWriteFailure>;

    /**
     * Sets the channel's own "Keep messages" (`null`: follow the
     * workspace); owners and admins only, never for a conversation.
     * `changed` says whether it moved.
     */
    readonly setMessageRetention: (
      access: ChannelAccess,
      keep: RetentionChoice | null,
    ) => Effect.Effect<
      { readonly channel: ChannelOfMember; readonly changed: boolean },
      ChannelWriteFailure
    >;

    /** What the channel's own `keep` would delete now; owners and admins only. */
    readonly estimateMessageRetention: (
      access: ChannelAccess,
      keep: RetentionChoice,
    ) => Effect.Effect<RetentionEstimate, WorkspaceActionNotAllowed | WorkspacesUnavailable>;

    /**
     * Stars or unstars the channel or conversation for the person; only
     * someone in it may. Answers whether it is starred now.
     */
    readonly setFavorite: (
      access: ChannelAccess,
      favorite: boolean,
    ) => Effect.Effect<boolean, WorkspaceActionNotAllowed | WorkspacesUnavailable>;

    /** The person joins a public channel. */
    readonly join: (access: ChannelAccess) => Effect.Effect<void, ChannelWriteFailure>;

    /** The person leaves the channel. Nobody leaves "general". */
    readonly leave: (access: ChannelAccess) => Effect.Effect<void, ChannelWriteFailure>;

    /** The people in the channel. */
    readonly listMembers: (
      access: ChannelAccess,
    ) => Effect.Effect<ReadonlyArray<ChannelMemberDetails>, WorkspacesUnavailable>;

    /** Unmatched Slack-only people who may be mentioned in a Slack-linked channel. */
    readonly listSlackPeople: (
      access: ChannelAccess,
      options?: ListChannelSlackPeopleOptions,
    ) => Effect.Effect<ChannelSlackPeoplePage, WorkspacesUnavailable>;

    /** The other companies that share the channel through Slack. */
    readonly listCompanies: (
      access: ChannelAccess,
    ) => Effect.Effect<ChannelCompaniesDetails, ChannelNotFound | WorkspacesUnavailable>;

    /** Adds a member of the workspace to the channel. */
    readonly addMember: (
      access: ChannelAccess,
      targetUserId: string,
    ) => Effect.Effect<void, ChannelWriteFailure | MemberNotFound>;

    /** Removes a person from the channel. */
    readonly removeMember: (
      access: ChannelAccess,
      targetUserId: string,
    ) => Effect.Effect<void, ChannelWriteFailure | MemberNotFound>;
  }
>()("@zeke/server/Channels") {
  /**
   * For a server without a database. Every call answers 503 with the
   * workspaces' answer: every channel route asks `Workspaces.memberOf`
   * first, which already answers that on such a server.
   */
  static readonly unavailable = Channels.of({
    accessForUser: () => Effect.fail(workspacesUnavailable),
    accessTo: () => Effect.fail(workspacesUnavailable),
    list: () => Effect.fail(workspacesUnavailable),
    listPublic: () => Effect.fail(workspacesUnavailable),
    create: () => Effect.fail(workspacesUnavailable),
    rename: () => Effect.fail(workspacesUnavailable),
    setDescription: () => Effect.fail(workspacesUnavailable),
    setArchived: () => Effect.fail(workspacesUnavailable),
    setMessageRetention: () => Effect.fail(workspacesUnavailable),
    estimateMessageRetention: () => Effect.fail(workspacesUnavailable),
    setFavorite: () => Effect.fail(workspacesUnavailable),
    join: () => Effect.fail(workspacesUnavailable),
    leave: () => Effect.fail(workspacesUnavailable),
    listMembers: () => Effect.fail(workspacesUnavailable),
    listSlackPeople: () => Effect.fail(workspacesUnavailable),
    listCompanies: () => Effect.fail(workspacesUnavailable),
    addMember: () => Effect.fail(workspacesUnavailable),
    removeMember: () => Effect.fail(workspacesUnavailable),
  });

  /**
   * For a server with a database. `slackBot`: `SLACK_BOT=on`, so each
   * linked channel says whether Zeke Sync may post there (`botPosts`).
   */
  static readonly fromDatabase = (
    database: Database["Service"],
    settings: { readonly slackBot?: boolean } = {},
  ) => {
    const run = runOn(database);
    const lists = { slackBot: settings.slackBot === true };

    return Channels.of({
      accessForUser: (user, rawWorkspaceId, rawChannelId) =>
        run(
          findChannelAccessForUser({
            workspaceId: rawWorkspaceId,
            userId: user.id,
            channelId: rawChannelId,
          }),
        ).pipe(
          Effect.catchTags({
            ...databaseFailures,
            NotAWorkspaceMember: () => Effect.fail(workspaceNotFound),
            NoChannelAccess: () => Effect.fail(channelNotFound),
          }),
        ),

      accessTo: (member, rawChannelId) =>
        run(findChannelAccess(member, rawChannelId)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            NotAWorkspaceMember: () => Effect.fail(workspaceNotFound),
            NoChannelAccess: () => Effect.fail(channelNotFound),
          }),
        ),

      list: (member) => run(listChannelsOf(member, lists)).pipe(Effect.catchTags(databaseFailures)),

      listPublic: (member) =>
        run(listPublicChannels(member, lists)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            WorkspaceRoleNotAllowed: () => Effect.fail(workspaceActionNotAllowed),
          }),
        ),

      create: (member, input) =>
        run(createChannel(member, input, lists)).pipe(
          Effect.catchTags({
            ...writeFailures,
            ChannelNameInUse: () => Effect.fail(channelNameTaken),
          }),
        ),

      rename: (access, name) =>
        run(renameChannel(access, name, lists)).pipe(
          Effect.catchTags({
            ...channelFailures,
            ChannelNameInUse: () => Effect.fail(channelNameTaken),
          }),
        ),

      setDescription: (access, description) =>
        run(setChannelDescription(access, description, lists)).pipe(
          Effect.catchTags(channelFailures),
        ),

      setArchived: (access, archived) =>
        run(setChannelArchived(access, archived, lists)).pipe(
          Effect.catchTags({
            ...channelFailures,
            ChannelSyncedWithSlack: () => Effect.fail(syncedChannelNotArchived),
          }),
        ),

      setMessageRetention: (access, keep) =>
        run(setChannelMessageRetention(access, keep, lists)).pipe(
          Effect.catchTags(channelFailures),
        ),

      estimateMessageRetention: (access, keep) =>
        run(estimateChannelRetention(access, keep)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            WorkspaceRoleNotAllowed: () => Effect.fail(workspaceActionNotAllowed),
          }),
        ),

      setFavorite: (access, favorite) =>
        run(setChannelFavorite(access, favorite)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            WorkspaceRoleNotAllowed: () => Effect.fail(joinChannelToFavorite),
          }),
        ),

      join: (access) => run(joinChannel(access)).pipe(Effect.catchTags(channelFailures)),

      leave: (access) => run(leaveChannel(access)).pipe(Effect.catchTags(channelFailures)),

      listMembers: (access) =>
        run(listChannelMembers(access)).pipe(Effect.catchTags(databaseFailures)),

      listSlackPeople: (access, options) =>
        run(listChannelSlackPeople(access, options)).pipe(Effect.catchTags(databaseFailures)),

      listCompanies: (access) =>
        run(listChannelCompanies(access)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            NoChannelAccess: () => Effect.fail(channelNotFound),
          }),
        ),

      addMember: (access, targetUserId) =>
        run(addChannelMember(access, targetUserId)).pipe(
          Effect.catchTags({
            ...channelFailures,
            WorkspaceMemberNotFound: () => Effect.fail(memberNotFound),
          }),
        ),

      removeMember: (access, targetUserId) =>
        run(removeChannelMember(access, targetUserId)).pipe(
          Effect.catchTags({
            ...channelFailures,
            ChannelMemberNotFound: () => Effect.fail(notInChannel),
          }),
        ),
    });
  };
}

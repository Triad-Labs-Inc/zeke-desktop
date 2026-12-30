import type {
  ChannelAccess,
  ModeratorSlackDelete,
  ResumedChannelSlackDm,
  SlackChannelEvent,
  SlackLinkMade,
  SlackPeopleListing,
  SlackReadMarkKey,
  SlackSharedChannelLinkMade,
  StoppedChannelSlackDm,
  WorkspaceMember,
} from "@zeke/db";
import type {
  ChannelNameTaken,
  ChannelNotFound,
  ChannelVisibility,
  CreateSlackSharedChannelRequest,
  InvalidWorkspaceRequest,
  LinkSlackChannelRequest,
  MatchSlackPersonRequest,
  MemberNotFound,
  SlackAccountNeeded,
  SlackAlreadyConnected,
  SlackAutoSyncAction,
  SlackAutoSyncList,
  SlackChannel,
  SlackChannelNotFound,
  SlackChannelsPage,
  SlackConnectNotFound,
  SlackConnectStarted,
  SlackConnection,
  SlackDmScopesMissing,
  SlackDmSyncDisabled,
  SlackDmSyncRemoving,
  SlackEmojiImport,
  SlackEmojiScopeMissing,
  SlackEmojiTryLater,
  SlackLinkChoices,
  SlackLinkNotFound,
  SlackLinkNotPrivate,
  SlackLinkNotPublic,
  SlackLinkTaken,
  SlackMatchTaken,
  SlackNotConnected,
  SlackNotSetUp,
  SlackOtherTeam,
  SlackPeoplePage,
  SlackPerson,
  SlackPersonNotFound,
  SlackSharedChannelsScopesMissing,
  SlackTeamTaken,
  SlackTooManyAttempts,
  StartSlackConnectRequest,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
  WorkspacesUnavailable,
} from "@zeke/shared/Server";
import type { Effect, Option, Redacted } from "effect";
import type { SignedInUser } from "../Auth.ts";
import type { Picture } from "../otherSiteFetch.ts";
import type { PeopleReadOutcome } from "./peopleRead.ts";
import type { SlackCallFailure, SlackTokenRevoked } from "./slackApi.ts";
import type { AutoSyncActed, AutoSyncActFailure } from "./slackAutoSync.ts";
import type { UnseenDmOutcome } from "./slackDmDiscovery.ts";
import type { DmPromotionStepResult } from "./slackDmPromotion.ts";
import type { DmRemovalStepResult } from "./slackDmRemoval.ts";
import type { SlackDmPromotionTarget, SlackDmRemovalTarget } from "./slackDmRules.ts";
import type { EmojiImportStepResult } from "./slackEmojiImport.ts";
import type { SlackFileDownload, SlackFileDownloadFailure } from "./slackFileDownloads.ts";
import type { FileStepResult } from "./slackFiles.ts";
import type { HistoryStepResult } from "./slackHistory.ts";
import type { InboxResult } from "./slackInbound.ts";
import type { OutboundResult } from "./slackOutbound.ts";
import type { ReadMarkResult, ReadsFromSlack } from "./slackReadMarks.ts";
import type { CreateSlackSharedChannelFailure } from "./slackSharedChannels.ts";
import type { SlackCallbackOutcome, SlackChange, SlackChannelCreated } from "./slackTypes.ts";

/**
 * The Slack bridge service contract (`Slack` in `Slack.ts`).
 */
export interface SlackService {
  /** Whether this server has the Slack app set up. */
  readonly available: boolean;

  /** The workspace's connection and the member's own account. */
  readonly connection: (
    member: WorkspaceMember,
  ) => Effect.Effect<SlackConnection, WorkspacesUnavailable>;

  /**
   * Starts connecting: the workspace (an owner or admin only), or the
   * member's own account (anyone, once the workspace is connected).
   * Answers Slack's authorize address, with a new state whose hash only
   * is stored.
   */
  readonly startConnect: (
    member: WorkspaceMember,
    request: StartSlackConnectRequest,
  ) => Effect.Effect<
    SlackConnectStarted,
    | SlackNotSetUp
    | SlackNotConnected
    | SlackDmSyncDisabled
    | SlackTooManyAttempts
    | WorkspaceNotFound
    | WorkspaceActionNotAllowed
    | WorkspacesUnavailable
  >;

  /**
   * Slack sent the browser back: spends the state, exchanges the code,
   * and holds the connection for the starter's finish. Never fails: the
   * outcome is for the page to say.
   */
  readonly completeCallback: (input: {
    readonly code: string | null;
    readonly state: string | null;
    readonly error: string | null;
  }) => Effect.Effect<SlackCallbackOutcome>;

  /**
   * Finishes with the finish code, for the session's own person only,
   * still an owner or admin of the attempt's workspace (any member, for
   * their own account). Answers which workspace and its connection now.
   * A refused finish ends the attempt, and its token is queued and
   * revoked at Slack in the background.
   */
  readonly finish: (
    user: SignedInUser,
    code: string,
  ) => Effect.Effect<
    {
      readonly workspaceId: string;
      /** Whoever finished it, as a member of the workspace. */
      readonly member: WorkspaceMember;
      readonly connection: SlackConnection;
      /**
       * For a workspace connection, the first read of Slack's people,
       * for the route to run in the background; nothing otherwise.
       */
      readonly readPeople: Effect.Effect<PeopleReadOutcome>;
      /**
       * For a workspace connection, the Slack workspace's picture taken as
       * the workspace's own (`slackTeamIcon.ts`), for the route to run in
       * the background, since it waits on Slack twice; answers whether it
       * was taken. Nothing otherwise. Never fails.
       */
      readonly importTeamIcon: Effect.Effect<boolean>;
      /**
       * The read of Slack's channels the connection made due (which
       * channels this account is in), for the route to run in the
       * background.
       */
      readonly readChannels: Effect.Effect<ReadonlyArray<SlackChange>>;
      /**
       * After Zeke Sync was approved (`SLACK_BOT=on`): the bot put in
       * the workspace's linked channels, for the route to run in the
       * background; nothing otherwise.
       */
      readonly addBot: Effect.Effect<ReadonlyArray<SlackChange>>;
      /**
       * Zeke Sync was approved with this finish (`SLACK_BOT=on` only):
       * the channel list's `botPosts` changes with it.
       */
      readonly botApproved: boolean;
    },
    | SlackNotSetUp
    | SlackConnectNotFound
    | SlackTeamTaken
    | SlackAlreadyConnected
    | SlackNotConnected
    | SlackOtherTeam
    | WorkspaceActionNotAllowed
    | WorkspacesUnavailable
  >;

  /**
   * Disconnects the workspace: an owner or admin only. Its tokens leave
   * our rows at once for the revocation queue, and are revoked at Slack
   * in the background.
   */
  readonly disconnect: (
    member: WorkspaceMember,
  ) => Effect.Effect<void, WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable>;

  /**
   * Revokes at Slack, in the background, the queued tokens `ids` names
   * (a member's leaving or removal queues theirs: `leaveWorkspace`,
   * `removeWorkspaceMember`), each apart from the others. Returns at once
   * and never fails; the hourly sweep tries again what is left.
   */
  readonly revokeQueuedSoon: (ids: ReadonlyArray<string>) => Effect.Effect<void>;

  /**
   * Disconnects the member's own Slack account. Its token leaves our
   * rows at once for the revocation queue, and is revoked at Slack in
   * the background.
   */
  readonly disconnectOwn: (
    member: WorkspaceMember,
    options?: { readonly removeCopies?: boolean },
  ) => Effect.Effect<void, WorkspaceNotFound | WorkspacesUnavailable>;

  /** One page of the people read from Slack: everyone but guests. */
  readonly people: (
    member: WorkspaceMember,
    input: {
      readonly query: string;
      readonly cursor: string | null;
      readonly limit: number;
      /** `everyone` for a request with no `tab` (desktop 0.1.10 and earlier). */
      readonly listing: SlackPeopleListing;
    },
  ) => Effect.Effect<
    SlackPeoplePage,
    InvalidWorkspaceRequest | WorkspaceActionNotAllowed | WorkspacesUnavailable
  >;

  /**
   * The Slack picture of the workspace's Slack person `personId`, for
   * an owner, admin or member, or for a guest when the person wrote or
   * reacted in a channel the guest is in (`findSlackPersonPicture`;
   * `slackPictures.ts` in `@zeke/shared` says why only the server
   * fetches it): fetched from Slack's picture hosts
   * alone (`SlackApi.picture`), each time it is asked; the desktop app
   * keeps it in memory for the run. `SlackPersonNotFound` for no such
   * person, no picture, a picture Zeke will not serve, or one the
   * member may not see.
   */
  readonly picture: (
    member: WorkspaceMember,
    personId: string,
  ) => Effect.Effect<Picture, SlackPersonNotFound | WorkspacesUnavailable>;

  /**
   * An owner's or admin's choice for a Slack person: a member, "Not in
   * Zeke" or "Match automatically". Answers the person, whether
   * anything changed (a choice that changes nothing writes nothing), and
   * every member matched to someone after it.
   */
  readonly matchPerson: (
    member: WorkspaceMember,
    input: { readonly personId: string; readonly choice: MatchSlackPersonRequest },
  ) => Effect.Effect<
    {
      readonly person: SlackPerson;
      readonly changed: boolean;
      readonly matchedUserIds: ReadonlyArray<string>;
    },
    | SlackPersonNotFound
    | SlackMatchTaken
    | MemberNotFound
    | WorkspaceNotFound
    | WorkspaceActionNotAllowed
    | WorkspacesUnavailable
  >;

  /**
   * Refresh from Slack: owners and admins, while connected. Answers the
   * reads of the people and the channels to run in the background.
   */
  readonly refreshPeople: (member: WorkspaceMember) => Effect.Effect<
    {
      readonly readPeople: Effect.Effect<PeopleReadOutcome>;
      readonly readChannels: Effect.Effect<ReadonlyArray<SlackChange>>;
    },
    SlackNotConnected | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
  >;

  /** One page of the Slack channels Zeke read: everyone but guests. */
  readonly channels: (
    member: WorkspaceMember,
    input: { readonly query: string; readonly cursor: string | null; readonly limit: number },
  ) => Effect.Effect<
    SlackChannelsPage,
    InvalidWorkspaceRequest | WorkspaceActionNotAllowed | WorkspacesUnavailable
  >;

  /**
   * Links a Slack channel to a new or an existing Zeke channel: owners
   * and admins, and for a private Slack channel only one whose own
   * connected account is in it. Once the link has committed, reads the
   * Slack channel's newest message, with the token of someone connected
   * who can read it, for the link's boundary between history and live
   * messages; a read that fails leaves the link needing attention for
   * the hourly sweep (`slackLinks.ts` says why the read comes after).
   */
  readonly link: (
    member: WorkspaceMember,
    request: LinkSlackChannelRequest,
  ) => Effect.Effect<
    SlackLinkMade & {
      /** The tab's row after the link, `null` if not listed for them, `undefined` if unread. */
      readonly channel: SlackChannel | null | undefined;
    },
    | SlackNotSetUp
    | SlackChannelNotFound
    | SlackLinkTaken
    | SlackLinkNotPrivate
    | SlackLinkNotPublic
    | ChannelNotFound
    | ChannelNameTaken
    | WorkspaceNotFound
    | WorkspaceActionNotAllowed
    | WorkspacesUnavailable
  >;

  /**
   * "Add Zeke Sync": puts the bot in the link's Slack channel again,
   * owners and admins only, even one someone took it out of in Slack (a
   * private channel with the member's own token, if they can invite).
   * Answers the tab's row after the try, or `None` (which the route answers
   * with 404): when `SLACK_BOT=off`, checked first before the role for any
   * signed-in member; when `SLACK_BOT=on`, after checking owner/admin role
   * (non-admins receive `WorkspaceActionNotAllowed` / 403), if no ready bot
   * exists for the workspace.
   */
  readonly addBot: (
    member: WorkspaceMember,
    linkId: string,
  ) => Effect.Effect<
    Option.Option<{ readonly channel: SlackChannel | null }>,
    SlackLinkNotFound | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
  >;

  /** `SLACK_BOT=on`: the bot's routes and keys exist. */
  readonly botOn: boolean;

  /**
   * The picture of a Zeke Sync bot post's icon token
   * (`GET /api/slack/icons/<token>`, `slack/slackIcons.ts`), or `None`:
   * with `SLACK_BOT=off`, before anything is read, and for a token of
   * another shape, unknown or retired, of a member removed, without a
   * picture, or one Google did not give within the rules. Fails only
   * when the database cannot answer.
   */
  readonly icon: (token: string) => Effect.Effect<Option.Option<Picture>, WorkspacesUnavailable>;

  /** Turns a link off, keeping its channel: owners and admins. */
  readonly unlink: (
    member: WorkspaceMember,
    linkId: string,
  ) => Effect.Effect<
    {
      readonly channelId: string;
      readonly visibility: ChannelVisibility;
      readonly seenByActor: boolean;
      /** The tab's row after the unlink, as `link` answers it. */
      readonly channel: SlackChannel | null | undefined;
    },
    SlackLinkNotFound | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
  >;

  /**
   * The Zeke channels an owner or admin may link the Slack channel (the
   * tab's row) to, read when the link dialog opens.
   */
  readonly linkChoices: (
    member: WorkspaceMember,
    slackChannelId: string,
  ) => Effect.Effect<
    SlackLinkChoices,
    SlackChannelNotFound | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
  >;

  /**
   * "Auto-sync new channels" on or off: owners and admins of a
   * connected workspace. Answers whether it changed.
   */
  readonly setAutoSync: (
    member: WorkspaceMember,
    on: boolean,
  ) => Effect.Effect<
    { readonly changed: boolean },
    SlackNotConnected | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
  >;

  /**
   * The held channels and those auto-sync linked: owners and admins.
   * Settles the workspace first, answering the change that made.
   */
  readonly autoSyncList: (
    member: WorkspaceMember,
  ) => Effect.Effect<
    { readonly list: SlackAutoSyncList; readonly changes: ReadonlyArray<SlackChange> },
    WorkspaceActionNotAllowed | WorkspacesUnavailable
  >;

  /**
   * After a message was sent from Zeke in a channel synced with Slack:
   * when that ended Undo of a channel auto-sync made, the workspace's
   * room hears it (the tab's `canUndo`). Never fails; one indexed
   * statement unless the channel is one auto-sync made.
   */
  readonly zekeWroteIn: (access: ChannelAccess) => Effect.Effect<ReadonlyArray<SlackChange>>;

  /**
   * An owner's or admin's decision for the held or auto-synced Slack
   * channel `slackChannelRowId` (the tab's row): a held one linked to
   * the channel of its name or created under another name, as a link
   * does (its boundary read, the bot added, its history queued), or
   * dismissed; an auto-synced one removed (Undo: its files' bytes and
   * then its messages go after the answer, the sweep finishing).
   */
  readonly autoSyncAct: (
    member: WorkspaceMember,
    slackChannelRowId: string,
    action: SlackAutoSyncAction,
  ) => Effect.Effect<AutoSyncActed, AutoSyncActFailure>;

  /**
   * One of Slack's channel events for the workspace connected to
   * `teamId`, then, when it named a channel Zeke does not know, a read
   * of the channels within the background's time; a `channel_created`
   * asks Slack about that one channel (`conversations.info`). Then
   * auto-sync links what it would. Answers that workspace when what its
   * Channels tab or a linked channel shows changed.
   */
  readonly channelChanged: (
    teamId: string,
    event: SlackChannelEvent | SlackChannelCreated,
    /** The envelope's `event_time`, in seconds, or `null` when it had none. */
    eventTime: number | null,
  ) => Effect.Effect<ReadonlyArray<SlackChange>, WorkspacesUnavailable>;

  /**
   * Slack's `user_change` and `team_join`: saves the person for the
   * workspace connected to `teamId`. Answers that workspace when what
   * its People tab shows changed.
   */
  readonly personChanged: (
    teamId: string,
    user: unknown,
  ) => Effect.Effect<ReadonlyArray<string>, WorkspacesUnavailable>;

  /**
   * After someone accepted an invite: in the background, matches them to
   * their Slack person by their own account or email now
   * (`matchJoinedSlackMember` in `@zeke/db`) rather than at the next read
   * of Slack's people, then, if that matched them, runs what a match
   * change runs (the authors' rewrite and the DM promotion). Never fails
   * and never delays the request; the hourly read of the people catches
   * anything it misses.
   */
  readonly matchJoinedMember: (workspaceId: string, userId: string) => Effect.Effect<void>;

  /**
   * Runs `call` with the member's own Slack token: the one way any call
   * to Slack as a person starts. `None` when the member has no connected
   * account. A token that no longer decrypts, or that Slack answers is
   * dead, turns the account `revoked` (`markSlackAccountDead`), the
   * workspace too for its last token, with a fixed log line, and the
   * workspace's room is told; the call then fails with
   * `SlackTokenRevoked`.
   */
  readonly withAccountToken: <A>(
    member: WorkspaceMember,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) => Effect.Effect<Option.Option<A>, SlackCallFailure | WorkspacesUnavailable>;

  /**
   * Runs `call` with the workspace's Zeke Sync bot token: the one way any
   * call to Slack as the bot starts, acting for nobody. `None` without
   * a connected workspace whose bot is ready, with `SLACK_BOT=off`
   * (the switch is checked here, for every call as the bot), or without
   * the Slack app set up. A token that no longer decrypts, or that Slack answers is
   * dead, turns the bot `revoked` (`markSlackBotDead`) and queues the
   * token, with a fixed log line, and the room is told; the workspace
   * stays connected, and the call fails with `SlackTokenRevoked`.
   */
  readonly withBotToken: <A, E = SlackCallFailure>(
    workspaceId: string,
    call: (token: Redacted.Redacted) => Effect.Effect<A, E>,
  ) => Effect.Effect<Option.Option<A>, E | SlackTokenRevoked | WorkspacesUnavailable>;

  /**
   * An owner's or admin's delete of someone else's message in a channel
   * synced with Slack, done in Slack first, in the request, as the plan
   * of `deleteMessage` in `@zeke/db` says (`slack/slackModeratorDeletes.ts`
   * says the answers). Zeke then deletes it with `deletedInSlack`.
   */
  readonly deleteForModerator: (
    member: WorkspaceMember,
    plan: ModeratorSlackDelete,
  ) => Effect.Effect<void, WorkspaceActionNotAllowed | WorkspacesUnavailable>;

  /** Whether a request to the events address is Slack's (`slackSignature.ts`). */
  readonly isSigned: (input: {
    readonly timestamp: string | undefined;
    readonly signature: string | undefined;
    readonly body: Uint8Array;
  }) => Effect.Effect<boolean>;

  /**
   * Slack's `tokens_revoked`: answers the Zeke workspaces it changed (a
   * workspace's last token takes every link with it).
   */
  readonly tokensRevoked: (
    teamId: string,
    slackUserIds: ReadonlyArray<string>,
    botUserIds?: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<SlackChange>, WorkspacesUnavailable>;

  /** Slack's `app_uninstalled`: answers the Zeke workspace it disconnected, if any. */
  readonly appUninstalled: (
    teamId: string,
  ) => Effect.Effect<string | undefined, WorkspacesUnavailable>;

  /**
   * The hourly sweep: deletes expired attempts (queueing the tokens of
   * those approved and never finished), then revokes what the queue
   * holds that is due, at most `revokesPerClaim` a run, and gives up on
   * tokens queued `slackRevokeGiveUpDays` ago; then goes on with the
   * reads of Slack's people still due (each read a day after the last
   * one too), the reads of Slack's channels still due, auto-sync for the
   * workspaces with it on and the removals an Undo started, and the links
   * whose boundary is not read yet. Answers the workspaces that changed,
   * for their rooms to be told. Logs a failure; never fails.
   */
  readonly sweep: Effect.Effect<ReadonlyArray<SlackChange>>;

  /**
   * A signed `message`, `reaction_added` or `reaction_removed` event of
   * Slack team `teamId` about Slack channel `slackChannelId`, with its
   * envelope as Slack sent it: stored in `slack_inbox` only when that
   * channel has an active link (a second delivery adds nothing, nor
   * does the same message under another `event_id`, by `dedupeKey`:
   * `slackEventDedupeKey` in `slackRoutes.ts`) and handed to the live
   * queue. Answers `"stored"` when enqueued, `"duplicate"` when already
   * settled, `"unlinked"` when no active link exists, and `"failed"` only
   * when the database failed, for the route to ask Slack to send it again.
   */
  readonly receiveEvent: (input: {
    readonly teamId: string;
    readonly slackChannelId: string;
    readonly dedupeKey: string | null;
    readonly eventId: string;
    readonly eventType: string;
    readonly eventTime: number;
    readonly payload: unknown;
  }) => Effect.Effect<"stored" | "duplicate" | "unlinked" | "failed">;

  /**
   * Discovers and links an unseen Slack DM (`im_created`, `message.im`, or
   * `message.mpim`) on demand using an opted-in participant's own token.
   * Answers `"retry"` on transient failures so the route returns 503.
   */
  readonly discoverUnseenDm: (input: {
    readonly teamId: string;
    readonly slackChannelId: string;
    readonly candidateSlackUserIds: ReadonlyArray<string>;
    readonly afterLinked?: Effect.Effect<boolean>;
  }) => Effect.Effect<UnseenDmOutcome>;

  /**
   * The live queue's consumer (`slack/slackInbound.ts`): works one batch
   * of stored events and answers when each queue message should come back.
   */
  readonly takeEvents: (rowIds: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<InboxResult>>;

  /**
   * The jobs Zeke's writes in channels synced with Slack left
   * (`slack/slackOutbound.ts`), as the live queue's consumer: works one
   * batch's and answers when each queue message should come back.
   */
  readonly takeOutbound: (
    jobIds: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<OutboundResult>>;

  /**
   * Hands the jobs a Zeke write just saved (`slackJobId`) to the live
   * queue. Never fails: a job not sent waits for the hourly sweep.
   */
  readonly sendToSlack: (jobIds: ReadonlyArray<string>) => Effect.Effect<void>;

  /**
   * The person's read position in a channel moved and the mark route's
   * statement said it may need a read mark in Slack: hands the live
   * queue one message of ids (`slack/slackReadMarks.ts`). Never fails;
   * nothing goes while read marks are off on this server.
   */
  readonly markReadInSlack: (key: SlackReadMarkKey) => Effect.Effect<void>;

  /**
   * Reads from Slack for the member (`POST …/slack/account/reads`): reads
   * their own cursor in at most `slackReadsPerRun` linked channels that
   * show unread for them, and moves their read positions forward to
   * match (`slack/slackReadMarks.ts`). Answers how many channels it
   * checked and where it moved, for the route to tell the person's apps;
   * nothing on a server without Slack set up. `admit` counts the ask in
   * the room, run only once there is a channel to ask Slack about: no
   * means nothing is asked.
   */
  readonly readFromSlack: (
    member: WorkspaceMember,
    admit: Effect.Effect<boolean>,
  ) => Effect.Effect<ReadsFromSlack, WorkspacesUnavailable>;

  /**
   * The read marks for Slack of one live queue batch, as its consumer:
   * answers when each one's queue message should come back.
   */
  readonly takeReadMarks: (
    keys: ReadonlyArray<SlackReadMarkKey>,
  ) => Effect.Effect<ReadonlyArray<ReadMarkResult>>;

  /**
   * The hourly sweep of the inbox: sends the queue the rows that have not
   * moved for a while, and deletes the rows done with three days ago,
   * each bounded (`slack/slackInbox.ts`), then sends again the read marks
   * whose queue message was lost. Logs a failure; never fails.
   */
  readonly sweepInbox: Effect.Effect<void>;

  /**
   * One pass of the rewrite of Slack people's messages whose match
   * changed (`rewriteSlackAuthors` in `@zeke/db`) for the workspace,
   * the live queue's work: tells each channel it changed
   * `MessagesChanged`, and sends the queue another pass while more
   * waits. Logs a failure; never fails.
   */
  readonly rewriteAuthors: (workspaceId: string) => Effect.Effect<void>;

  /**
   * The history queue's consumer (`slack/slackHistory.ts`): one step of
   * the history copy `copyId`, answering what the queue does next.
   */
  readonly takeHistoryStep: (copyId: string) => Effect.Effect<HistoryStepResult>;

  /**
   * The file copy's step on the history queue (`slack/slackFiles.ts`):
   * copies the next Slack file of message `messageId`, answering what
   * the queue does next.
   */
  readonly takeFileStep: (messageId: string) => Effect.Effect<FileStepResult>;

  /**
   * A step of a post's uploads to Slack on the history queue
   * (`slack/slackOutbound.ts`): uploads the next file of job `jobId`,
   * answering what the queue does next.
   */
  readonly takeUploadStep: (jobId: string) => Effect.Effect<FileStepResult>;

  /**
   * Slack's `file_deleted` or `file_unshared` for one of team `teamId`'s
   * files (`slack/slackFiles.ts`'s `removedInSlack`): the file leaves the
   * Zeke messages that show it. For the events request's background;
   * never fails.
   */
  readonly fileRemovedInSlack: (input: {
    readonly teamId: string;
    readonly slackFileId: string;
    readonly kind: "deleted" | "unshared";
  }) => Effect.Effect<void>;

  /**
   * The bytes of the Slack file left in Slack at `position` of message
   * `messageId`, for the person whose `access` it is, read from Slack
   * with a connected account's token and stored nowhere
   * (`slack/slackFileDownloads.ts`): its body as Slack's file host
   * streams it, its exact size and its stored name.
   */
  readonly downloadFile: (
    access: ChannelAccess,
    input: { readonly messageId: string; readonly position: number },
  ) => Effect.Effect<SlackFileDownload, SlackFileDownloadFailure>;

  /**
   * The hourly sweep of history copies: sends the history queue the
   * copies still to do that have not moved for a while, at most
   * `historySweepCopies`, and the messages whose Slack files have
   * waited a while, at most `filesSweepMessages`; then picks up
   * messages of files alone a Worker from before files skipped
   * (`slackHistory.ts`'s `pickUp`). Logs a failure; never fails.
   */
  readonly sweepHistory: Effect.Effect<void>;

  /**
   * Where the member stands for importing the connected Slack
   * workspace's custom emoji, and the workspace's last import
   * (`slack/slackEmojiImport.ts`).
   */
  readonly emojiImport: (
    member: WorkspaceMember,
  ) => Effect.Effect<SlackEmojiImport, WorkspacesUnavailable>;

  /**
   * Starts an import of Slack's custom emoji, owners and admins only, with
   * their own Slack account's `emoji:read`; one running is answered as it
   * is.
   */
  readonly startEmojiImport: (
    member: WorkspaceMember,
  ) => Effect.Effect<
    SlackEmojiImport,
    | SlackEmojiScopeMissing
    | SlackEmojiTryLater
    | SlackNotSetUp
    | SlackNotConnected
    | WorkspaceActionNotAllowed
    | WorkspaceNotFound
    | WorkspacesUnavailable
  >;

  /** One step of an import, for the history queue's consumer. Never fails. */
  readonly takeEmojiImportStep: (importId: string) => Effect.Effect<EmojiImportStepResult>;

  /** Owners and admins: turn "Let people sync their Slack DMs" on or off for the workspace. */
  readonly setAllowDmSync: (
    member: WorkspaceMember,
    allowed: boolean,
  ) => Effect.Effect<
    { readonly changed: boolean; readonly linksChanged: boolean },
    SlackNotConnected | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
  >;

  /** Any active member: turn DM sync on for themselves using their own Slack account. */
  readonly startDmSync: (
    member: WorkspaceMember,
  ) => Effect.Effect<
    { readonly activated: boolean },
    | SlackNotConnected
    | SlackDmSyncDisabled
    | SlackAccountNeeded
    | SlackDmScopesMissing
    | SlackDmSyncRemoving
    | WorkspaceNotFound
    | WorkspacesUnavailable
  >;

  /** Any active member: turn DM sync off for themselves, keeping or removing copies. */
  readonly stopDmSync: (
    member: WorkspaceMember,
    options: { readonly removeCopies: boolean },
  ) => Effect.Effect<
    { readonly changed: boolean; readonly linksChanged: boolean; readonly removing: boolean },
    WorkspaceNotFound | WorkspacesUnavailable
  >;

  /** A conversation participant: stop Slack DM sync for themselves on one DM (copies stay). */
  readonly stopChannelDmSync: (
    access: ChannelAccess,
  ) => Effect.Effect<StoppedChannelSlackDm, WorkspacesUnavailable>;

  /** A conversation participant: resume Slack DM sync for themselves on one previously stopped DM. */
  readonly resumeChannelDmSync: (
    access: ChannelAccess,
  ) => Effect.Effect<
    ResumedChannelSlackDm,
    | SlackNotConnected
    | SlackDmSyncDisabled
    | SlackAccountNeeded
    | SlackDmScopesMissing
    | WorkspacesUnavailable
  >;

  /** Runs one batched DM copy removal step for the history queue. Never fails. */
  readonly takeDmRemovalStep: (target: SlackDmRemovalTarget) => Effect.Effect<DmRemovalStepResult>;

  /** Runs one bounded DM participant promotion continuation for the history queue. Never fails. */
  readonly takeDmPromotionStep: (
    target: SlackDmPromotionTarget,
  ) => Effect.Effect<DmPromotionStepResult>;

  /** Owners and admins: turn Slack Connect shared channels on or off for the workspace. */
  readonly setSharedChannels: (
    member: WorkspaceMember,
    enabled: boolean,
  ) => Effect.Effect<
    { readonly changed: boolean },
    | SlackNotConnected
    | SlackSharedChannelsScopesMissing
    | WorkspaceNotFound
    | WorkspaceActionNotAllowed
    | WorkspacesUnavailable
  >;

  /**
   * Owners and admins: create a new Slack channel (admin's own Slack account
   * first, Zeke Sync fallback), send a Slack Connect invite to `recipientEmail`,
   * and link it to a new Zeke channel with a pending external invite.
   */
  readonly createSharedChannel: (
    member: WorkspaceMember,
    request: CreateSlackSharedChannelRequest,
  ) => Effect.Effect<SlackSharedChannelLinkMade, CreateSlackSharedChannelFailure>;

  /**
   * Slack's `shared_channel_invite_accepted` or `shared_channel_invite_declined`:
   * updates the stored external invite status and returns workspace room changes.
   */
  readonly sharedInviteResolved: (input: {
    readonly teamId: string;
    readonly slackInviteId?: string;
    readonly slackChannelId?: string;
    readonly outcome: "accepted" | "declined";
  }) => Effect.Effect<ReadonlyArray<SlackChange>, WorkspacesUnavailable>;
}

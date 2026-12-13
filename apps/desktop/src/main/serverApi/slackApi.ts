import {
  type ChannelArchived,
  CreateSlackSharedChannelRequest,
  MatchSlackPersonRequest,
  messageSlackRetryPath,
  SetSlackSharedChannelsRequest,
  SlackAccountNeeded,
  SlackAutoSyncAction,
  SlackAutoSyncDone,
  SlackAutoSyncList,
  SlackChannelLinked,
  SlackChannelsPage,
  SlackChannelUnlinked,
  SlackConnectFinished,
  slackConnectFinishPath,
  SlackConnection,
  type SlackConnectPurpose,
  SlackConnectStarted,
  SlackDmLinkUpdated,
  SlackEmojiImport,
  SlackFileTryLater,
  SlackLinkBotAdded,
  SlackLinkChoices,
  type SlackLinkTarget,
  SlackPeoplePage,
  type SlackPeopleShow,
  SlackPersonMatched,
  SlackReadsChecked,
  SlackSharedChannelCreated,
  SlackSyncRetried,
  StartSlackConnectRequest,
  workspaceEmojiImportPath,
  workspaceSlackAccountDisconnectPath,
  workspaceSlackAccountReadsPath,
  workspaceSlackAutoSyncChannelPath,
  workspaceSlackAutoSyncPath,
  workspaceSlackChannelsPath,
  workspaceSlackConnectPath,
  workspaceSlackDisconnectPath,
  workspaceSlackDmResumePath,
  workspaceSlackDmStopPath,
  workspaceSlackDmsPath,
  workspaceSlackDmsStartPath,
  workspaceSlackDmsStopPath,
  workspaceSlackLinkBotPath,
  workspaceSlackLinkChoicesPath,
  workspaceSlackLinkPath,
  workspaceSlackLinksPath,
  workspaceSlackPath,
  workspaceSlackPeoplePath,
  workspaceSlackPersonMatchPath,
  workspaceSlackPersonPicturePath,
  workspaceSlackRefreshPath,
  workspaceSlackSharedChannelsPath,
} from "@zeke/shared";
import { messageSlackFileDownloadPath } from "@zeke/shared/slackFiles";
import { Effect, Schema } from "effect";
import {
  channelArchived,
  downloadingTooFast,
  nameTaken,
  noSuchChannel,
  noSuchFile,
  noSuchMember,
  noSuchWorkspace,
  notAllowedOrInvalid,
  refusalTagOf,
  slackAccountNeeded,
  slackAlreadyConnected,
  slackAutoSyncKept,
  slackAutoSyncNotFound,
  slackChannelNotFound,
  slackConnectNotFound,
  slackDmScopesMissing,
  slackDmSyncDisabled,
  slackDmSyncRemoving,
  slackEmojiScopeMissing,
  slackEmojiTryLater,
  slackFileTryLater,
  slackFileUnreachable,
  slackLinkNotFound,
  slackLinkNotPrivate,
  slackLinkNotPublic,
  slackLinkTaken,
  slackLinkWidensAccess,
  slackMatchTaken,
  slackNotConnected,
  slackNotSetUp,
  slackOtherTeam,
  slackPersonNotFound,
  slackSharedChannelFailed,
  slackSharedChannelInvalidEmail,
  slackSharedChannelPlanRequired,
  slackSharedChannelRestricted,
  slackSharedChannelsDisabled,
  slackSharedChannelsScopesMissing,
  slackSharedChannelTryLater,
  slackTeamTaken,
  slackTooManyAttempts,
  withEmojiDetails,
  withRetryAfter,
  withSentence,
  withSharedChannelSentence,
} from "../serverRefusals.ts";
import {
  bearer,
  bodylessJsonRequest,
  encodeBody,
  failureFor,
  jsonRequest,
  type ServerApiTransport,
  slackFileHeadersTimeout,
  unexpectedAnswer,
} from "./transport.ts";
import {
  type ChannelsCallFailure,
  type CustomEmojiCallFailure,
  type FileBody,
  RouteMissing,
  type SlackCallFailure,
  type SlackFileReadFailure,
  type SlackPictureReadFailure,
  type WorkspaceCallFailure,
} from "./types.ts";

const decodeSlackConnection = Schema.decodeUnknownEffect(SlackConnection);
const decodeSlackReadsChecked = Schema.decodeUnknownEffect(SlackReadsChecked);
const decodeSlackEmojiImport = Schema.decodeUnknownEffect(SlackEmojiImport);
const decodeSlackConnectStarted = Schema.decodeUnknownEffect(SlackConnectStarted);
const decodeSlackConnectFinished = Schema.decodeUnknownEffect(SlackConnectFinished);
const encodeStartSlackConnect = Schema.encodeEffect(StartSlackConnectRequest);
const encodeMatchSlackPerson = Schema.encodeEffect(MatchSlackPersonRequest);
const decodeSlackPeoplePage = Schema.decodeUnknownEffect(SlackPeoplePage);
const decodeSlackPersonMatched = Schema.decodeUnknownEffect(SlackPersonMatched);
const decodeSlackChannelsPage = Schema.decodeUnknownEffect(SlackChannelsPage);
const decodeSlackChannelLinked = Schema.decodeUnknownEffect(SlackChannelLinked);
const decodeSlackChannelUnlinked = Schema.decodeUnknownEffect(SlackChannelUnlinked);
const decodeSlackLinkBotAdded = Schema.decodeUnknownEffect(SlackLinkBotAdded);
const decodeSlackLinkChoices = Schema.decodeUnknownEffect(SlackLinkChoices);
const decodeSlackAutoSyncList = Schema.decodeUnknownEffect(SlackAutoSyncList);
const decodeSlackAutoSyncDone = Schema.decodeUnknownEffect(SlackAutoSyncDone);
const encodeSlackAutoSyncAction = Schema.encodeEffect(SlackAutoSyncAction);
const encodeSetSlackSharedChannels = Schema.encodeEffect(SetSlackSharedChannelsRequest);
const encodeCreateSlackSharedChannel = Schema.encodeEffect(CreateSlackSharedChannelRequest);
const decodeSlackSharedChannelCreated = Schema.decodeUnknownEffect(SlackSharedChannelCreated);
const decodeSlackSyncRetried = Schema.decodeUnknownEffect(SlackSyncRetried);
const decodeSlackDmLinkUpdated = Schema.decodeUnknownEffect(SlackDmLinkUpdated);

export interface SlackApi {
  /**
   * Try again for what the token's person wrote about message
   * `messageId` that did not reach Slack, at `POST
   * …/messages/<messageId>/slack-retry`: answers how many writes go to
   * Slack again. A 403 `WorkspaceActionNotAllowed` says why not (their
   * Slack account is not connected); the message itself comes back
   * through the change catch-up.
   */
  retrySlackSync(
    token: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Effect.Effect<SlackSyncRetried, ChannelsCallFailure | ChannelArchived | SlackAccountNeeded>;

  /**
   * Starts reading the Slack file left in Slack at `position` of message
   * `messageId`, which the server streams from Slack
   * (`GET …/messages/<id>/slack-files/<position>/download`), as
   * `readFile` does: the answer's headers, with the body still to
   * read. Its headers may wait longer than another request's, since the
   * server asks Slack first.
   */
  readSlackFile(
    token: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    position: number,
  ): Effect.Effect<FileBody, SlackFileReadFailure>;

  /**
   * Starts reading the Slack picture of the workspace's Slack person
   * `slackPersonId`, at `GET …/slack/people/<id>/picture`, as
   * `readFile` does: the answer's headers, with the body still to
   * read. `SlackPersonNotFound` for no picture to give.
   */
  readSlackPicture(
    token: string,
    workspaceId: string,
    slackPersonId: string,
  ): Effect.Effect<FileBody, SlackPictureReadFailure>;

  /** Where the person stands for the import of Slack's emoji, and the last import. */
  getSlackEmojiImport(
    token: string,
    workspaceId: string,
  ): Effect.Effect<SlackEmojiImport, CustomEmojiCallFailure>;

  /** Starts an import of Slack's emoji (owners and admins), at `POST …/emoji/import`. */
  startSlackEmojiImport(
    token: string,
    workspaceId: string,
  ): Effect.Effect<SlackEmojiImport, CustomEmojiCallFailure>;

  /** The workspace's Slack connection, from `GET /api/workspaces/<id>/slack`. */
  getSlackConnection(
    token: string,
    workspaceId: string,
  ): Effect.Effect<SlackConnection, SlackCallFailure>;

  /**
   * Starts connecting Slack, at `POST …/slack/connect`: answers Slack's
   * address, for the system browser. The workspace (owners and admins),
   * or the person's own account (`own`: anyone, once connected).
   */
  startSlackConnect(
    token: string,
    workspaceId: string,
    desktopBuild: "installed" | "development",
    purpose?: SlackConnectPurpose,
    /** Also ask Slack for leave to read the workspace's emoji (an owner's or admin's own account, for the import). */
    emoji?: boolean,
    /** Also ask Slack for personal DM sync scopes (`own` purpose only). */
    dms?: boolean,
    /** Also ask Slack for incremental Slack Connect shared-channel bot scopes (`workspace` purpose only). */
    sharedChannels?: boolean,
  ): Effect.Effect<SlackConnectStarted, SlackCallFailure>;

  /**
   * Finishes a connection with the code Slack's page showed, at
   * `POST /api/slack/connect/finish`, with the token of whoever started it.
   */
  finishSlackConnect(
    token: string,
    code: string,
  ): Effect.Effect<SlackConnectFinished, SlackCallFailure>;

  /** Disconnects the workspace from Slack, at `POST …/slack/disconnect`. Owners and admins. */
  disconnectSlack(
    token: string,
    workspaceId: string,
  ): Effect.Effect<SlackConnection, SlackCallFailure>;

  /** Disconnects the person's own Slack account, at `POST …/slack/account/disconnect`. */
  disconnectSlackAccount(
    token: string,
    workspaceId: string,
    removeCopies?: boolean,
  ): Effect.Effect<SlackConnection, SlackCallFailure>;

  /**
   * Asks the server to read the person's own cursors in Slack for the
   * linked channels that show unread for them, at `POST
   * …/slack/account/reads`; any member. A server before the route
   * answers 404 with no tag: `RouteMissing`.
   */
  readFromSlack(
    token: string,
    workspaceId: string,
  ): Effect.Effect<SlackReadsChecked, WorkspaceCallFailure | RouteMissing>;

  /** Reads the people from Slack again, at `POST …/slack/refresh`. Owners and admins. */
  refreshSlackPeople(
    token: string,
    workspaceId: string,
  ): Effect.Effect<SlackConnection, SlackCallFailure>;

  /** One page of the people read from Slack, at `GET …/slack/people`. Everyone but guests. */
  listSlackPeople(
    token: string,
    workspaceId: string,
    page: {
      readonly query: string;
      readonly cursor: string | null;
      /** How many people the page holds, when more than a page (a reload of the rows shown). */
      readonly limit?: number;
      /** The tab (`?tab=`), and for `members` its filter. */
      readonly show: SlackPeopleShow;
    },
  ): Effect.Effect<SlackPeoplePage, SlackCallFailure>;

  /**
   * An owner's or admin's choice for a Slack person (a member, "Not in
   * Zeke", or "Match automatically"), at `PUT …/slack/people/<id>/match`.
   */
  matchSlackPerson(
    token: string,
    workspaceId: string,
    personId: string,
    choice: MatchSlackPersonRequest,
  ): Effect.Effect<SlackPersonMatched, SlackCallFailure>;

  /** One page of the Slack channels Zeke read, at `GET …/slack/channels`. Everyone but guests. */
  listSlackChannels(
    token: string,
    workspaceId: string,
    page: {
      readonly query: string;
      readonly cursor: string | null;
      /** How many channels the page holds, when more than a page (a reload of the rows shown). */
      readonly limit?: number;
    },
  ): Effect.Effect<SlackChannelsPage, SlackCallFailure>;

  /**
   * Links a Slack channel (the Channels tab's `id`) to a new or an
   * existing Zeke channel, at `POST …/slack/links`. Owners and admins.
   */
  linkSlackChannel(
    token: string,
    workspaceId: string,
    slackChannelId: string,
    target: SlackLinkTarget,
  ): Effect.Effect<SlackChannelLinked, SlackCallFailure>;

  /** Turns a link off, at `DELETE …/slack/links/<id>`. Owners and admins. */
  unlinkSlackChannel(
    token: string,
    workspaceId: string,
    linkId: string,
  ): Effect.Effect<SlackChannelUnlinked, SlackCallFailure>;

  /**
   * "Add Zeke Sync": puts the bot in the link's Slack channel, at `POST
   * …/slack/links/<id>/bot`. Owners and admins, on a server with
   * `SLACK_BOT=on`; any other answers 404, which reads as an answer the
   * app did not expect.
   */
  addSlackBot(
    token: string,
    workspaceId: string,
    linkId: string,
  ): Effect.Effect<SlackLinkBotAdded, SlackCallFailure>;

  /**
   * The Zeke channels a Slack channel (the Channels tab's `id`) may be
   * linked to, at `GET …/slack/link-choices`. Owners and admins.
   */
  slackLinkChoices(
    token: string,
    workspaceId: string,
    slackChannelId: string,
  ): Effect.Effect<SlackLinkChoices, SlackCallFailure>;

  /**
   * Turns "Auto-sync new channels" on or off, at `PUT …/slack/auto-sync`,
   * answering the connection. Owners and admins.
   */
  setSlackAutoSync(
    token: string,
    workspaceId: string,
    on: boolean,
  ): Effect.Effect<SlackConnection, SlackCallFailure>;

  /**
   * Turns "Allow direct message sync" on or off, at
   * `PUT …/slack/dms`, answering the connection. Owners and admins.
   */
  setSlackDmPolicy(
    token: string,
    workspaceId: string,
    allowed: boolean,
  ): Effect.Effect<SlackConnection, SlackCallFailure>;

  /**
   * Starts personal Slack DM sync for the signed-in member, at
   * `POST …/slack/dms/start`, answering the connection.
   */
  startSlackDmSync(
    token: string,
    workspaceId: string,
  ): Effect.Effect<SlackConnection, SlackCallFailure>;

  /**
   * Stops personal Slack DM sync for the signed-in member, at
   * `POST …/slack/dms/stop`, keeping or removing copies as asked.
   */
  stopSlackDmSync(
    token: string,
    workspaceId: string,
    removeCopies: boolean,
  ): Effect.Effect<SlackConnection, SlackCallFailure>;

  /** Stops Slack sync on one DM for the signed-in member, at `POST …/slack/dms/<id>/stop`. */
  stopChannelSlackDmSync(
    token: string,
    workspaceId: string,
    channelId: string,
  ): Effect.Effect<SlackDmLinkUpdated, SlackCallFailure>;

  /** Resumes Slack sync on one DM for the signed-in member, at `POST …/slack/dms/<id>/resume`. */
  resumeChannelSlackDmSync(
    token: string,
    workspaceId: string,
    channelId: string,
  ): Effect.Effect<SlackDmLinkUpdated, SlackCallFailure>;

  /**
   * Turns Slack Connect shared channels on or off for the workspace, at
   * `PUT …/slack/shared-channels`, answering the connection. Owners and admins.
   */
  setSlackSharedChannels(
    token: string,
    workspaceId: string,
    enabled: boolean,
  ): Effect.Effect<SlackConnection, SlackCallFailure>;

  /**
   * Creates a new Slack Connect shared channel, sends the external invite,
   * and links it to a new Zeke channel, at `POST …/slack/shared-channels`.
   * Owners and admins.
   */
  createSlackSharedChannel(
    token: string,
    workspaceId: string,
    request: CreateSlackSharedChannelRequest,
  ): Effect.Effect<SlackSharedChannelCreated, SlackCallFailure>;

  /** The held and auto-synced channels, at `GET …/slack/auto-sync`. Owners and admins. */
  listSlackAutoSync(
    token: string,
    workspaceId: string,
  ): Effect.Effect<SlackAutoSyncList, SlackCallFailure>;

  /**
   * Decides for one held or auto-synced Slack channel (the Channels tab's
   * `id`), at `POST …/slack/auto-sync/<id>`. Owners and admins.
   */
  decideSlackAutoSync(
    token: string,
    workspaceId: string,
    slackChannelId: string,
    action: SlackAutoSyncAction,
  ): Effect.Effect<SlackAutoSyncDone, SlackCallFailure>;
}

export const makeSlackApi = ({
  send,
  sendReadingRefusals,
  openFileBody,
}: ServerApiTransport): SlackApi => ({
  getSlackConnection: (token, workspaceId) =>
    sendReadingRefusals(
      workspaceSlackPath(workspaceId),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeSlackConnection,
    ),

  startSlackConnect: (
    token,
    workspaceId,
    desktopBuild,
    purpose = "workspace",
    emoji = false,
    dms = false,
    sharedChannels = false,
  ) =>
    Effect.gen(function* () {
      // Optional scope flags only when asked: a request without them stays unchanged.
      const body = yield* encodeBody(
        encodeStartSlackConnect({
          purpose,
          desktopBuild,
          ...(emoji ? { emoji: true } : {}),
          ...(dms ? { dms: true } : {}),
          ...(sharedChannels ? { sharedChannels: true } : {}),
        }),
      );
      return yield* sendReadingRefusals(
        workspaceSlackConnectPath(workspaceId),
        jsonRequest("POST", body, bearer(token)),
        [
          noSuchWorkspace,
          slackNotSetUp,
          slackTooManyAttempts,
          slackNotConnected,
          slackDmSyncDisabled,
        ],
        decodeSlackConnectStarted,
      );
    }),

  finishSlackConnect: (token, code) =>
    sendReadingRefusals(
      slackConnectFinishPath,
      jsonRequest("POST", JSON.stringify({ code }), bearer(token)),
      [
        slackNotSetUp,
        slackConnectNotFound,
        slackTeamTaken,
        slackAlreadyConnected,
        slackNotConnected,
        slackOtherTeam,
      ],
      decodeSlackConnectFinished,
    ),

  disconnectSlack: (token, workspaceId) =>
    sendReadingRefusals(
      workspaceSlackDisconnectPath(workspaceId),
      bodylessJsonRequest("POST", bearer(token)),
      [noSuchWorkspace],
      decodeSlackConnection,
    ),

  disconnectSlackAccount: (token, workspaceId, removeCopies = false) =>
    sendReadingRefusals(
      workspaceSlackAccountDisconnectPath(workspaceId),
      removeCopies
        ? jsonRequest("POST", JSON.stringify({ removeCopies: true }), bearer(token))
        : bodylessJsonRequest("POST", bearer(token)),
      [noSuchWorkspace],
      decodeSlackConnection,
    ),

  readFromSlack: (token, workspaceId) =>
    Effect.gen(function* () {
      const { status, body } = yield* send(workspaceSlackAccountReadsPath(workspaceId), {
        ...bodylessJsonRequest("POST", bearer(token)),
        readRefusalBody: true,
      });
      if (status === 404 && refusalTagOf(body) === undefined) {
        return yield* new RouteMissing();
      }
      if (status !== 200) {
        return yield* withSentence(
          failureFor(status, body, [...notAllowedOrInvalid, noSuchWorkspace]),
          body,
        );
      }
      return yield* decodeSlackReadsChecked(body).pipe(Effect.mapError(() => unexpectedAnswer));
    }),

  refreshSlackPeople: (token, workspaceId) =>
    sendReadingRefusals(
      workspaceSlackRefreshPath(workspaceId),
      bodylessJsonRequest("POST", bearer(token)),
      [noSuchWorkspace, slackNotConnected],
      decodeSlackConnection,
    ),

  listSlackPeople: (token, workspaceId, page) => {
    const search = new URLSearchParams({ query: page.query });
    if (page.cursor !== null) {
      search.set("cursor", page.cursor);
    }
    if (page.limit !== undefined) {
      search.set("limit", String(page.limit));
    }
    search.set("tab", page.show.tab);
    if (page.show.tab === "members") {
      search.set("filter", page.show.filter);
    }
    return sendReadingRefusals(
      `${workspaceSlackPeoplePath(workspaceId)}?${search.toString()}`,
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeSlackPeoplePage,
    );
  },

  matchSlackPerson: (token, workspaceId, personId, choice) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeMatchSlackPerson(choice));
      return yield* sendReadingRefusals(
        workspaceSlackPersonMatchPath(workspaceId, personId),
        jsonRequest("PUT", body, bearer(token)),
        [noSuchWorkspace, noSuchMember, slackPersonNotFound, slackMatchTaken],
        decodeSlackPersonMatched,
      );
    }),

  listSlackChannels: (token, workspaceId, page) => {
    const search = new URLSearchParams({ query: page.query });
    if (page.cursor !== null) {
      search.set("cursor", page.cursor);
    }
    if (page.limit !== undefined) {
      search.set("limit", String(page.limit));
    }
    return sendReadingRefusals(
      `${workspaceSlackChannelsPath(workspaceId)}?${search.toString()}`,
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeSlackChannelsPage,
    );
  },

  linkSlackChannel: (token, workspaceId, slackChannelId, target) =>
    sendReadingRefusals(
      workspaceSlackLinksPath(workspaceId),
      jsonRequest("POST", JSON.stringify({ slackChannelId, target }), bearer(token)),
      [
        noSuchWorkspace,
        noSuchChannel,
        nameTaken,
        slackNotSetUp,
        slackChannelNotFound,
        slackLinkTaken,
        slackLinkNotPrivate,
      ],
      decodeSlackChannelLinked,
    ),

  unlinkSlackChannel: (token, workspaceId, linkId) =>
    sendReadingRefusals(
      workspaceSlackLinkPath(workspaceId, linkId),
      bodylessJsonRequest("DELETE", bearer(token)),
      [noSuchWorkspace, slackLinkNotFound],
      decodeSlackChannelUnlinked,
    ),

  addSlackBot: (token, workspaceId, linkId) =>
    sendReadingRefusals(
      workspaceSlackLinkBotPath(workspaceId, linkId),
      bodylessJsonRequest("POST", bearer(token)),
      [noSuchWorkspace, slackLinkNotFound],
      decodeSlackLinkBotAdded,
    ),

  slackLinkChoices: (token, workspaceId, slackChannelId) =>
    sendReadingRefusals(
      workspaceSlackLinkChoicesPath(workspaceId, slackChannelId),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace, slackChannelNotFound],
      decodeSlackLinkChoices,
    ),

  setSlackAutoSync: (token, workspaceId, on) =>
    sendReadingRefusals(
      workspaceSlackAutoSyncPath(workspaceId),
      jsonRequest("PUT", JSON.stringify({ on }), bearer(token)),
      [noSuchWorkspace, slackNotConnected],
      decodeSlackConnection,
    ),

  setSlackDmPolicy: (token, workspaceId, allowed) =>
    sendReadingRefusals(
      workspaceSlackDmsPath(workspaceId),
      jsonRequest("PUT", JSON.stringify({ allowed }), bearer(token)),
      [noSuchWorkspace, slackNotConnected],
      decodeSlackConnection,
    ),

  startSlackDmSync: (token, workspaceId) =>
    sendReadingRefusals(
      workspaceSlackDmsStartPath(workspaceId),
      bodylessJsonRequest("POST", bearer(token)),
      [
        noSuchWorkspace,
        slackNotConnected,
        slackAccountNeeded,
        slackDmSyncDisabled,
        slackDmScopesMissing,
        slackDmSyncRemoving,
      ],
      decodeSlackConnection,
    ),

  stopSlackDmSync: (token, workspaceId, removeCopies) =>
    sendReadingRefusals(
      workspaceSlackDmsStopPath(workspaceId),
      jsonRequest("POST", JSON.stringify({ removeCopies }), bearer(token)),
      [noSuchWorkspace, slackNotConnected],
      decodeSlackConnection,
    ),

  stopChannelSlackDmSync: (token, workspaceId, channelId) =>
    sendReadingRefusals(
      workspaceSlackDmStopPath(workspaceId, channelId),
      bodylessJsonRequest("POST", bearer(token)),
      [noSuchWorkspace, noSuchChannel, slackNotSetUp],
      decodeSlackDmLinkUpdated,
    ),

  resumeChannelSlackDmSync: (token, workspaceId, channelId) =>
    sendReadingRefusals(
      workspaceSlackDmResumePath(workspaceId, channelId),
      bodylessJsonRequest("POST", bearer(token)),
      [
        noSuchWorkspace,
        noSuchChannel,
        slackNotSetUp,
        slackNotConnected,
        slackAccountNeeded,
        slackDmSyncDisabled,
        slackDmScopesMissing,
      ],
      decodeSlackDmLinkUpdated,
    ),

  setSlackSharedChannels: (token, workspaceId, enabled) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeSetSlackSharedChannels({ enabled }));
      return yield* sendReadingRefusals(
        workspaceSlackSharedChannelsPath(workspaceId),
        jsonRequest("PUT", body, bearer(token)),
        [noSuchWorkspace, slackNotConnected, slackSharedChannelsScopesMissing],
        decodeSlackConnection,
      );
    }),

  createSlackSharedChannel: (token, workspaceId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeCreateSlackSharedChannel(request));
      return yield* sendReadingRefusals(
        workspaceSlackSharedChannelsPath(workspaceId),
        jsonRequest("POST", body, bearer(token)),
        [
          noSuchWorkspace,
          nameTaken,
          slackNotSetUp,
          slackNotConnected,
          slackSharedChannelsDisabled,
          slackSharedChannelsScopesMissing,
          slackSharedChannelPlanRequired,
          slackSharedChannelRestricted,
          slackSharedChannelInvalidEmail,
          slackSharedChannelTryLater,
          slackSharedChannelFailed,
        ],
        decodeSlackSharedChannelCreated,
        withSharedChannelSentence,
      );
    }),

  listSlackAutoSync: (token, workspaceId) =>
    sendReadingRefusals(
      workspaceSlackAutoSyncPath(workspaceId),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeSlackAutoSyncList,
    ),

  decideSlackAutoSync: (token, workspaceId, slackChannelId, action) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeSlackAutoSyncAction(action));
      return yield* sendReadingRefusals(
        workspaceSlackAutoSyncChannelPath(workspaceId, slackChannelId),
        jsonRequest("POST", body, bearer(token)),
        [
          noSuchWorkspace,
          noSuchChannel,
          nameTaken,
          slackNotSetUp,
          slackChannelNotFound,
          slackLinkTaken,
          slackLinkNotPrivate,
          slackLinkNotPublic,
          slackLinkWidensAccess,
          slackAutoSyncNotFound,
          slackAutoSyncKept,
        ],
        decodeSlackAutoSyncDone,
      );
    }),

  readSlackFile: (token, workspaceId, channelId, messageId, position) =>
    openFileBody(
      messageSlackFileDownloadPath(workspaceId, channelId, messageId, position),
      token,
      [
        ...notAllowedOrInvalid,
        noSuchWorkspace,
        noSuchChannel,
        noSuchFile,
        slackFileUnreachable,
        slackFileTryLater,
        downloadingTooFast,
      ],
      slackFileHeadersTimeout,
      (failure, body) =>
        failure instanceof SlackFileTryLater ? withRetryAfter(failure, body) : failure,
    ),

  getSlackEmojiImport: (token, workspaceId) =>
    sendReadingRefusals(
      workspaceEmojiImportPath(workspaceId),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeSlackEmojiImport,
    ),

  startSlackEmojiImport: (token, workspaceId) =>
    sendReadingRefusals(
      workspaceEmojiImportPath(workspaceId),
      jsonRequest("POST", "{}", bearer(token)),
      [
        noSuchWorkspace,
        slackEmojiScopeMissing,
        slackEmojiTryLater,
        slackNotSetUp,
        slackNotConnected,
      ],
      decodeSlackEmojiImport,
      withEmojiDetails,
    ),

  readSlackPicture: (token, workspaceId, slackPersonId) =>
    openFileBody(workspaceSlackPersonPicturePath(workspaceId, slackPersonId), token, [
      ...notAllowedOrInvalid,
      noSuchWorkspace,
      slackPersonNotFound,
    ]),

  retrySlackSync: (token, workspaceId, channelId, messageId) =>
    sendReadingRefusals(
      messageSlackRetryPath(workspaceId, channelId, messageId),
      bodylessJsonRequest("POST", bearer(token)),
      [noSuchWorkspace, noSuchChannel, channelArchived, slackAccountNeeded],
      decodeSlackSyncRetried,
    ),
});

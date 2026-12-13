import {
  AccountId,
  ChannelId,
  maxPastedSlackCodeLength,
  SlackAutoSyncAction,
  SlackConnectPurpose,
  slackChannelsQueryMaxLength,
  type SlackLinkChoicesView,
  SlackPeopleShow,
  slackPeopleQueryMaxLength,
  SlackPersonId,
  SlackView,
  type SlackViewEncoded,
  WorkspaceId,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type SlackChannel, type SlackDmLinkActionResult } from "../../ipc.ts";
import { Slack } from "./Slack.ts";
import { slackNotices } from "./slackNotices.ts";

/**
 * The main process's answers to the window's Slack requests, without
 * Electron: `index.ts` registers each with `ipcMain.handle`, and tests call
 * them directly. The window is not trusted: every argument is decoded
 * before use, and a bad one changes nothing. Every answer is the encoded
 * `SlackView`, which never holds a token, an address or a code.
 */

export const encodeSlackView = Schema.encodeSync(SlackView);

const onWorkspace = Schema.Struct({ accountId: AccountId, workspaceId: WorkspaceId });
const decodeWorkspace = Schema.decodeUnknownOption(onWorkspace);
const decodeWorkspaceConnect = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onWorkspace.fields,
    sharedChannels: Schema.optionalKey(Schema.Boolean),
  }),
);
/** The person's own account to connect, optionally requesting emoji or DM scopes. */
const decodeOwnConnect = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onWorkspace.fields,
    emoji: Schema.optionalKey(Schema.Boolean),
    dms: Schema.optionalKey(Schema.Boolean),
  }),
);
const decodeOwnDisconnect = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onWorkspace.fields,
    removeCopies: Schema.optionalKey(Schema.Boolean),
  }),
);
const decodeDmPolicy = Schema.decodeUnknownOption(
  Schema.Struct({ ...onWorkspace.fields, allowed: Schema.Boolean }),
);
const decodeStopDmSync = Schema.decodeUnknownOption(
  Schema.Struct({ ...onWorkspace.fields, removeCopies: Schema.Boolean }),
);
const decodeChannelDmSync = Schema.decodeUnknownOption(
  Schema.Struct({ ...onWorkspace.fields, channelId: ChannelId }),
);
const decodeSharedChannels = Schema.decodeUnknownOption(
  Schema.Struct({ ...onWorkspace.fields, enabled: Schema.Boolean }),
);
const decodePasted = Schema.decodeUnknownOption(
  Schema.Struct({
    text: Schema.String.check(Schema.isMaxLength(maxPastedSlackCodeLength)),
    purpose: Schema.optionalKey(SlackConnectPurpose),
  }),
);
const decodeShown = Schema.decodeUnknownOption(
  Schema.Struct({ ...onWorkspace.fields, shown: Schema.Boolean }),
);
const decodeSearch = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onWorkspace.fields,
    query: Schema.String.check(Schema.isMaxLength(slackPeopleQueryMaxLength)),
    show: SlackPeopleShow,
  }),
);
/**
 * A Slack person's id is Zeke's own UUID; the choice is the request's
 * (`MatchSlackPersonRequest`), its member a user id, as an account's is.
 */
const decodeMatch = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onWorkspace.fields,
    personId: SlackPersonId,
    choice: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("member"), userId: AccountId }),
      Schema.Struct({ kind: Schema.Literal("notInZeke") }),
      Schema.Struct({ kind: Schema.Literal("automatic") }),
    ]),
  }),
);

const decodeChannelsSearch = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onWorkspace.fields,
    query: Schema.String.check(Schema.isMaxLength(slackChannelsQueryMaxLength)),
  }),
);
/** A Slack channel's and a link's ids are Zeke's own UUIDs. */
const zekeId = Schema.String.check(Schema.isUUID());
const decodeLink = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onWorkspace.fields,
    slackChannelId: zekeId,
    target: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("new") }),
      Schema.Struct({ kind: Schema.Literal("existing"), channelId: ChannelId }),
    ]),
  }),
);
const decodeChoices = Schema.decodeUnknownOption(
  Schema.Struct({ ...onWorkspace.fields, slackChannelId: zekeId }),
);
const decodeUnlink = Schema.decodeUnknownOption(
  Schema.Struct({ ...onWorkspace.fields, slackChannelId: zekeId, linkId: zekeId }),
);

const decodeAutoSyncSwitch = Schema.decodeUnknownOption(
  Schema.Struct({ ...onWorkspace.fields, on: Schema.Boolean }),
);
const decodeAutoSyncDecision = Schema.decodeUnknownOption(
  Schema.Struct({ ...onWorkspace.fields, slackChannelId: zekeId, action: SlackAutoSyncAction }),
);

const refused = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

export type SlackIpcHandlers = Record<
  Exclude<
    SlackChannel,
    | typeof IpcChannel.slackLinkChoices
    | typeof IpcChannel.stopChannelSlackDmSync
    | typeof IpcChannel.resumeChannelSlackDmSync
  >,
  (input: unknown) => Effect.Effect<SlackViewEncoded>
> & {
  /** The link dialog's choices (not the whole `SlackView`). */
  readonly [IpcChannel.slackLinkChoices]: (input: unknown) => Effect.Effect<SlackLinkChoicesView>;
  readonly [IpcChannel.stopChannelSlackDmSync]: (
    input: unknown,
  ) => Effect.Effect<SlackDmLinkActionResult>;
  readonly [IpcChannel.resumeChannelSlackDmSync]: (
    input: unknown,
  ) => Effect.Effect<SlackDmLinkActionResult>;
};

export const makeSlackIpcHandlers = Effect.gen(function* () {
  const slack = yield* Slack;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(slack.view), Effect.map(encodeSlackView));

  const decoded =
    <T>(
      decode: (input: unknown) => Option.Option<T>,
      what: string,
      act: (value: T) => Effect.Effect<void>,
    ) =>
    (input: unknown) => {
      const request = decode(input);
      return answer(Option.isSome(request) ? act(request.value) : refused(what));
    };

  const withWorkspace = (
    what: string,
    act: (accountId: string, workspaceId: string) => Effect.Effect<void>,
  ) => decoded(decodeWorkspace, what, (request) => act(request.accountId, request.workspaceId));

  const handlers: SlackIpcHandlers = {
    [IpcChannel.getSlack]: () => answer(Effect.void),
    [IpcChannel.refreshSlack]: () => answer(slack.refresh),
    [IpcChannel.reloadSlack]: () => answer(slack.refreshQuietly),
    [IpcChannel.connectSlack]: decoded(
      decodeWorkspaceConnect,
      "a Slack connect request",
      (request) =>
        slack.connect(
          request.accountId,
          request.workspaceId,
          "workspace",
          false,
          false,
          request.sharedChannels === true,
        ),
    ),
    [IpcChannel.connectOwnSlack]: decoded(
      decodeOwnConnect,
      "a Slack account connect request",
      (request) =>
        slack.connect(
          request.accountId,
          request.workspaceId,
          "own",
          request.emoji === true,
          request.dms === true,
        ),
    ),
    [IpcChannel.disconnectOwnSlack]: decoded(
      decodeOwnDisconnect,
      "a Slack account disconnect request",
      (request) =>
        slack.disconnectOwn(request.accountId, request.workspaceId, request.removeCopies === true),
    ),
    [IpcChannel.refreshSlackPeople]: withWorkspace(
      "a Slack refresh request",
      (accountId, workspaceId) => slack.refreshFromSlack(accountId, workspaceId),
    ),
    [IpcChannel.searchSlackPeople]: (input) => {
      const request = decodeSearch(input);
      return answer(
        Option.isSome(request)
          ? slack.searchPeople(
              request.value.accountId,
              request.value.workspaceId,
              request.value.query,
              request.value.show,
            )
          : refused("a Slack people search"),
      );
    },
    [IpcChannel.moreSlackPeople]: withWorkspace(
      "a Slack people page request",
      (accountId, workspaceId) => slack.morePeople(accountId, workspaceId),
    ),
    [IpcChannel.reportSlackPeopleShown]: (input) => {
      const report = decodeShown(input);
      return answer(
        Option.isSome(report)
          ? slack.setPeopleShown(
              report.value.accountId,
              report.value.workspaceId,
              report.value.shown,
            )
          : refused("a Slack People tab report"),
      );
    },
    [IpcChannel.matchSlackPerson]: (input) => {
      const request = decodeMatch(input);
      return answer(
        Option.isSome(request)
          ? slack.matchPerson(
              request.value.accountId,
              request.value.workspaceId,
              request.value.personId,
              request.value.choice,
            )
          : refused("a Slack match request"),
      );
    },
    [IpcChannel.searchSlackChannels]: (input) => {
      const request = decodeChannelsSearch(input);
      return answer(
        Option.isSome(request)
          ? slack.searchChannels(
              request.value.accountId,
              request.value.workspaceId,
              request.value.query,
            )
          : refused("a Slack channels search"),
      );
    },
    [IpcChannel.reportSlackChannelsShown]: (input) => {
      const report = decodeShown(input);
      return answer(
        Option.isSome(report)
          ? slack.setChannelsShown(
              report.value.accountId,
              report.value.workspaceId,
              report.value.shown,
            )
          : refused("a Slack Channels tab report"),
      );
    },
    [IpcChannel.moreSlackChannels]: withWorkspace(
      "a Slack channels page request",
      (accountId, workspaceId) => slack.moreChannels(accountId, workspaceId),
    ),
    [IpcChannel.linkSlackChannel]: (input) => {
      const request = decodeLink(input);
      return answer(
        Option.isSome(request)
          ? slack.linkChannel(
              request.value.accountId,
              request.value.workspaceId,
              request.value.slackChannelId,
              request.value.target,
            )
          : refused("a Slack link request"),
      );
    },
    [IpcChannel.unlinkSlackChannel]: (input) => {
      const request = decodeUnlink(input);
      return answer(
        Option.isSome(request)
          ? slack.unlinkChannel(
              request.value.accountId,
              request.value.workspaceId,
              request.value.slackChannelId,
              request.value.linkId,
            )
          : refused("a Slack unlink request"),
      );
    },
    [IpcChannel.addSlackBot]: (input) => {
      const request = decodeUnlink(input);
      return answer(
        Option.isSome(request)
          ? slack.addBot(
              request.value.accountId,
              request.value.workspaceId,
              request.value.slackChannelId,
              request.value.linkId,
            )
          : refused("an Add Zeke Sync request"),
      );
    },
    [IpcChannel.loadSlackAutoSync]: withWorkspace(
      "an auto-sync list request",
      (accountId, workspaceId) => slack.loadAutoSync(accountId, workspaceId),
    ),
    [IpcChannel.reportSlackAutoSyncShown]: (input) => {
      const report = decodeShown(input);
      return answer(
        Option.isSome(report)
          ? slack.setAutoSyncShown(
              report.value.accountId,
              report.value.workspaceId,
              report.value.shown,
            )
          : refused("an auto-sync list report"),
      );
    },
    [IpcChannel.setSlackAutoSync]: (input) => {
      const request = decodeAutoSyncSwitch(input);
      return answer(
        Option.isSome(request)
          ? slack.setAutoSync(request.value.accountId, request.value.workspaceId, request.value.on)
          : refused("an auto-sync switch request"),
      );
    },
    [IpcChannel.decideSlackAutoSync]: (input) => {
      const request = decodeAutoSyncDecision(input);
      return answer(
        Option.isSome(request)
          ? slack.decideAutoSync(
              request.value.accountId,
              request.value.workspaceId,
              request.value.slackChannelId,
              request.value.action,
            )
          : refused("an auto-sync decision"),
      );
    },
    [IpcChannel.setSlackDmPolicy]: decoded(decodeDmPolicy, "a Slack DM policy request", (request) =>
      slack.setDmPolicy(request.accountId, request.workspaceId, request.allowed),
    ),
    [IpcChannel.startSlackDmSync]: withWorkspace(
      "a Slack DM sync start request",
      (accountId, workspaceId) => slack.startDmSync(accountId, workspaceId),
    ),
    [IpcChannel.stopSlackDmSync]: decoded(
      decodeStopDmSync,
      "a Slack DM sync stop request",
      (request) => slack.stopDmSync(request.accountId, request.workspaceId, request.removeCopies),
    ),
    [IpcChannel.stopChannelSlackDmSync]: (input) => {
      const request = decodeChannelDmSync(input);
      return Option.isSome(request)
        ? slack.stopChannelDmSync(
            request.value.accountId,
            request.value.workspaceId,
            request.value.channelId,
          )
        : refused("a per-DM Slack sync stop request").pipe(
            Effect.as<SlackDmLinkActionResult>({ ok: false, notice: slackNotices.notDone }),
          );
    },
    [IpcChannel.resumeChannelSlackDmSync]: (input) => {
      const request = decodeChannelDmSync(input);
      return Option.isSome(request)
        ? slack.resumeChannelDmSync(
            request.value.accountId,
            request.value.workspaceId,
            request.value.channelId,
          )
        : refused("a per-DM Slack sync resume request").pipe(
            Effect.as<SlackDmLinkActionResult>({ ok: false, notice: slackNotices.notDone }),
          );
    },
    [IpcChannel.setSlackSharedChannels]: decoded(
      decodeSharedChannels,
      "a Slack shared channels request",
      (request) => slack.setSharedChannels(request.accountId, request.workspaceId, request.enabled),
    ),
    [IpcChannel.slackLinkChoices]: (input) => {
      const request = decodeChoices(input);
      return Option.isSome(request)
        ? slack.slackLinkChoices(
            request.value.accountId,
            request.value.workspaceId,
            request.value.slackChannelId,
          )
        : refused("a Slack link choices request").pipe(
            Effect.as({
              kind: "failed" as const,
              notice: slackNotices.notDone,
              canRetry: false,
            }),
          );
    },
    [IpcChannel.pasteSlackCode]: (input) => {
      const pasted = decodePasted(input);
      return answer(
        Option.isSome(pasted)
          ? slack.pasteCode(pasted.value.text, pasted.value.purpose)
          : refused("a Slack code"),
      );
    },
    [IpcChannel.retrySlackConnect]: () => answer(slack.tryAgain),
    [IpcChannel.cancelSlackConnect]: () => answer(slack.cancelConnect),
    [IpcChannel.disconnectSlack]: withWorkspace(
      "a Slack disconnect request",
      (accountId, workspaceId) => slack.disconnect(accountId, workspaceId),
    ),
  };
  return handlers;
});

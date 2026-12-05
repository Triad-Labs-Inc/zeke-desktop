import {
  ChannelNameTaken,
  InvalidWorkspaceRequest,
  type SlackAutoSyncAction,
  SlackAutoSyncKept,
  SlackAutoSyncNotFound,
  SlackLinkNotPublic,
  SlackLinkWidensAccess,
  ChannelNotFound,
  MemberNotFound,
  NotSignedIn,
  SlackAccountNeeded,
  SlackAlreadyConnected,
  SlackChannelNotFound,
  SlackConnectNotFound,
  SlackDmScopesMissing,
  SlackDmSyncDisabled,
  SlackDmSyncRemoving,
  SlackLinkNotFound,
  SlackLinkNotPrivate,
  SlackLinkTaken,
  SlackMatchTaken,
  SlackNotConnected,
  SlackNotSetUp,
  SlackOtherTeam,
  SlackPersonNotFound,
  SlackSharedChannelFailed,
  SlackSharedChannelInvalidEmail,
  SlackSharedChannelPlanRequired,
  SlackSharedChannelRestricted,
  SlackSharedChannelsDisabled,
  SlackSharedChannelsScopesMissing,
  SlackSharedChannelTryLater,
  SlackTeamTaken,
  SlackTooManyAttempts,
  WorkspaceActionNotAllowed,
} from "@zeke/shared";
import { channelNameRule } from "@zeke/shared/channelNames";
import { sessionNotices } from "../accounts/accountSessions.ts";
import { refusalSentence } from "../serverRefusals.ts";
import { type SlackCallFailure, ServerUnreachable } from "../ServerApi.ts";

/** What people read when something about Slack goes wrong. No ids, codes or jargon. */
export const slackNotices = {
  ...sessionNotices,
  notSetUp: "Slack is not set up on this server.",
  notAllowed: "Only owners and admins can connect or disconnect Slack.",
  notAllowedOwn: "Zeke could not connect your Slack account in this workspace.",
  notAllowedPeople: "Only owners and admins can match people or refresh them from Slack.",
  notConnected: "Slack is not connected to this workspace yet.",
  otherTeam: "That Slack account is in a different Slack workspace. Connect your account there.",
  personGone: "That person is no longer in the list.",
  matchTaken: "That member is matched to another person from Slack. Undo that match first.",
  memberGone: "That person is no longer a member of this workspace.",
  codeNotValid: "This code does not work. Start connecting Slack again.",
  teamTaken: "That Slack workspace is connected to another Zeke workspace.",
  alreadyConnected: "This workspace is connected to another Slack workspace. Disconnect it first.",
  browserNotOpened: "Zeke could not open your browser. Try again.",
  notDone: "Zeke could not do that. Try again.",
  notACode: "That is not a code from Slack's page. Copy the whole code and paste it again.",
  tooManyAttempts:
    "Several Slack connections are waiting to finish. Finish one, or start again in ten minutes.",
  notAllowedLinks: "Only owners and admins can link channels.",
  slackChannelGone: "That Slack channel isn't available to link.",
  linkTaken: "That channel is linked already. Turn that link off first.",
  linkNotPrivate: "A private Slack channel can only be linked to a private channel.",
  linkGone: "That channel is no longer linked.",
  zekeChannelGone: "That channel is no longer in Zeke.",
  noFreeName:
    "Zeke could not find a free name for the new channel. Link an existing channel instead.",
  linkNotPublic: "A public Slack channel can only be linked to a public channel.",
  notAllowedAutoSync: "Only owners and admins can decide how new Slack channels sync.",
  autoSyncGone: "That channel was decided already, or you can no longer see it.",
  autoSyncKept:
    "Someone wrote in this channel from Zeke, so it can't be removed. Turn its link off instead.",
  nameTakenForNew: "A channel in Zeke has that name. Choose another.",
  widensChanged:
    "Who would newly see this channel's Slack history changed. Check the people again, then link.",
  notAllowedBot:
    "Only workspace owners and admins can add Zeke Sync to a channel. Ask one of them to add it.",
  botLinkGone:
    "That channel is no longer linked to Slack, or you can no longer see it, so Zeke Sync was not added.",
  botNotAdded:
    "Zeke could not add Zeke Sync to this channel. Make sure Zeke Sync is approved for this workspace, then try again.",
  notAllowedDmPolicy: "Only owners and admins can change whether people can bring direct messages.",
  accountNeeded: "Connect your Slack account first.",
  dmSyncDisabled: "Direct message sync is turned off for this workspace by an admin.",
  dmScopesMissing: "Reconnect your Slack account to grant permission for direct messages.",
  dmSyncRemoving:
    "Zeke is still removing your earlier Slack direct message copies. Try again in a moment.",
  notAllowedSharedChannels: "Only owners and admins can manage shared channels.",
  sharedChannelsDisabled: "Turn on shared channels in Settings › Slack first.",
  sharedChannelsScopesMissing:
    "Approve Zeke Sync with shared-channel permissions in Settings › Slack first.",
  sharedChannelPlanRequired: "Slack Connect shared channels require a paid Slack plan.",
  sharedChannelRestricted:
    "Slack did not allow creating or sharing this channel. Check your Slack workspace's Slack Connect permissions.",
  sharedChannelInvalidEmail: "Slack could not send an invite to that email address.",
  sharedChannelTryLater: "Slack asked Zeke to slow down. Try again in a moment.",
  sharedChannelFailed: "Slack could not create or share that channel.",
  sharedChannelsUnavailable: "Shared channels are not available on this server.",
  sharedChannelInvalidRequest: "Enter a valid channel name and email address.",
} as const;

/**
 * The notice for a failed Slack call; `notAllowed` is what a refusal for
 * the person's role says when the server gave no sentence.
 */
export const noticeFor = (
  failure: SlackCallFailure,
  notAllowed: string = slackNotices.notAllowed,
) => {
  if (failure instanceof NotSignedIn) return slackNotices.signInAgain;
  if (failure instanceof SlackNotSetUp) return slackNotices.notSetUp;
  if (failure instanceof SlackConnectNotFound) return slackNotices.codeNotValid;
  if (failure instanceof SlackTeamTaken) return slackNotices.teamTaken;
  if (failure instanceof SlackAlreadyConnected) return slackNotices.alreadyConnected;
  if (failure instanceof SlackTooManyAttempts) return slackNotices.tooManyAttempts;
  if (failure instanceof SlackNotConnected) return slackNotices.notConnected;
  if (failure instanceof SlackOtherTeam) return slackNotices.otherTeam;
  if (failure instanceof SlackPersonNotFound) return slackNotices.personGone;
  if (failure instanceof SlackMatchTaken) return slackNotices.matchTaken;
  if (failure instanceof MemberNotFound) return slackNotices.memberGone;
  if (failure instanceof SlackChannelNotFound) return slackNotices.slackChannelGone;
  if (failure instanceof SlackLinkTaken) return slackNotices.linkTaken;
  if (failure instanceof SlackLinkNotPrivate) return slackNotices.linkNotPrivate;
  if (failure instanceof SlackLinkNotPublic) return slackNotices.linkNotPublic;
  if (failure instanceof SlackLinkWidensAccess) return slackNotices.widensChanged;
  if (failure instanceof SlackLinkNotFound) return slackNotices.linkGone;
  if (failure instanceof SlackAutoSyncNotFound) return slackNotices.autoSyncGone;
  if (failure instanceof SlackAutoSyncKept) return slackNotices.autoSyncKept;
  if (failure instanceof SlackAccountNeeded) return slackNotices.accountNeeded;
  if (failure instanceof SlackDmSyncDisabled) return slackNotices.dmSyncDisabled;
  if (failure instanceof SlackDmScopesMissing) return slackNotices.dmScopesMissing;
  if (failure instanceof SlackDmSyncRemoving) return slackNotices.dmSyncRemoving;
  if (failure instanceof SlackSharedChannelsDisabled) return slackNotices.sharedChannelsDisabled;
  if (failure instanceof SlackSharedChannelsScopesMissing) {
    return slackNotices.sharedChannelsScopesMissing;
  }
  if (failure instanceof SlackSharedChannelPlanRequired) {
    return slackNotices.sharedChannelPlanRequired;
  }
  if (failure instanceof SlackSharedChannelRestricted) {
    return slackNotices.sharedChannelRestricted;
  }
  if (failure instanceof SlackSharedChannelInvalidEmail) {
    return failure.message === "" ? slackNotices.sharedChannelInvalidEmail : failure.message;
  }
  if (failure instanceof SlackSharedChannelTryLater) return slackNotices.sharedChannelTryLater;
  if (failure instanceof SlackSharedChannelFailed) {
    return failure.message === "" ? slackNotices.sharedChannelFailed : failure.message;
  }
  if (failure instanceof ChannelNotFound) return slackNotices.zekeChannelGone;
  if (failure instanceof ChannelNameTaken) return slackNotices.noFreeName;
  if (failure instanceof WorkspaceActionNotAllowed) {
    return refusalSentence(failure) ?? notAllowed;
  }
  if (failure instanceof ServerUnreachable) return slackNotices.unreachable;
  return slackNotices.notDone;
};

/**
 * The notice for a failed "Add Zeke Sync" (`POST …/slack/links/<id>/bot`).
 * The route refuses for the role alone (403, with the server's general
 * sentence, so the window's own words say who may), for a link that is
 * gone or not the person's to see (`SlackLinkNotFound`), and, on a server
 * with the bot off or not approved, with a plain 404 that cannot be told
 * from a proxy's page: it reads as an unexpected answer, which the notice
 * covers both ways. What Slack itself answers the try (a refused join, a
 * rate limit, nobody to invite it) is not a failure: the row's bot state
 * says it after the answer.
 */
export const addBotNoticeFor = (failure: SlackCallFailure) => {
  if (failure instanceof WorkspaceActionNotAllowed) return slackNotices.notAllowedBot;
  if (failure instanceof SlackLinkNotFound) return slackNotices.botLinkGone;
  if (failure instanceof ServerUnreachable && failure.reason === "unexpected-answer") {
    return slackNotices.botNotAdded;
  }
  return noticeFor(failure);
};

/**
 * The notice for a failed decision on a held or auto-synced channel
 * (`POST …/slack/auto-sync/<id>`): a name refused for "Create as a new
 * channel" says what to change, and the rest reads as any Slack call's.
 */
export const autoSyncNoticeFor = (failure: SlackCallFailure, action: SlackAutoSyncAction) => {
  if (action.kind === "create" && failure instanceof ChannelNameTaken) {
    return slackNotices.nameTakenForNew;
  }
  if (action.kind === "create" && failure instanceof InvalidWorkspaceRequest) {
    return channelNameRule;
  }
  return noticeFor(failure, slackNotices.notAllowedAutoSync);
};

/**
 * The notice for a failed shared-channels toggle (`PUT …/slack/shared-channels`):
 * maps a 404 (`SLACK_BOT=off`) to a plain notice and falls back to the general
 * Slack notice rules (never asking for a channel name or email on a boolean toggle).
 */
export const sharedChannelsToggleNoticeFor = (failure: SlackCallFailure): string => {
  if (failure instanceof ServerUnreachable && failure.reason === "unexpected-answer") {
    return slackNotices.sharedChannelsUnavailable;
  }
  return noticeFor(failure, slackNotices.notAllowedSharedChannels);
};

/**
 * The notice for a failed shared-channel creation (`POST …/slack/shared-channels`):
 * preserves the server's plain sentence when it distinguishes Zeke vs Slack name
 * clashes or same-workspace vs invalid emails, and maps a 404 (`SLACK_BOT=off`)
 * to a plain notice.
 */
export const createSharedChannelNoticeFor = (failure: SlackCallFailure): string => {
  if (failure instanceof ChannelNameTaken) {
    return failure.message;
  }
  if (failure instanceof InvalidWorkspaceRequest) {
    return slackNotices.sharedChannelInvalidRequest;
  }
  return sharedChannelsToggleNoticeFor(failure);
};

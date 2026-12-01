import {
  ChannelNameTaken,
  ChannelNotFound,
  MemberNotFound,
  NotSignedIn,
  SlackAlreadyConnected,
  SlackChannelNotFound,
  SlackChannelUnreadable,
  SlackConnectNotFound,
  SlackLinkNotFound,
  SlackLinkNotPrivate,
  SlackLinkTaken,
  SlackMatchTaken,
  SlackNotConnected,
  SlackNotSetUp,
  SlackOtherTeam,
  SlackPersonNotFound,
  SlackTeamTaken,
  SlackTooManyAttempts,
  WorkspaceActionNotAllowed,
} from "@zeke/shared";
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
  slackChannelGone: "That Slack channel can't be linked now. Refresh from Slack and try again.",
  slackChannelUnreadable:
    "Zeke could not read that channel in Slack. Someone who connected their Slack must be in it. Try again.",
  linkTaken: "That channel is linked already. Turn that link off first.",
  linkNotPrivate: "A private Slack channel can only be linked to a private channel.",
  linkGone: "That channel is no longer linked.",
  zekeChannelGone: "That channel is no longer in Zeke.",
  noFreeName:
    "Zeke could not find a free name for the new channel. Link an existing channel instead.",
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
  if (failure instanceof SlackChannelUnreadable) return slackNotices.slackChannelUnreadable;
  if (failure instanceof SlackLinkTaken) return slackNotices.linkTaken;
  if (failure instanceof SlackLinkNotPrivate) return slackNotices.linkNotPrivate;
  if (failure instanceof SlackLinkNotFound) return slackNotices.linkGone;
  if (failure instanceof ChannelNotFound) return slackNotices.zekeChannelGone;
  if (failure instanceof ChannelNameTaken) return slackNotices.noFreeName;
  if (failure instanceof WorkspaceActionNotAllowed) {
    return refusalSentence(failure) ?? notAllowed;
  }
  if (failure instanceof ServerUnreachable) return slackNotices.unreachable;
  return slackNotices.notDone;
};

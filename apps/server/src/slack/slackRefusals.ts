import {
  ChannelNotFound,
  SlackChannelNotFound,
  SlackLinkNotPrivate,
  SlackLinkNotPublic,
  SlackLinkTaken,
  SlackNotConnected,
  SlackNotSetUp,
} from "@zeke/shared";

/**
 * The Slack routes' refusals that both the Slack service (`Slack.ts`) and
 * auto-sync (`slackAutoSync.ts`) answer, each one value with its words.
 */

export const notSetUp = new SlackNotSetUp({ message: "Slack is not set up on this server." });

export const notConnected = new SlackNotConnected({
  message: "Slack is not connected to this workspace yet.",
});

export const slackChannelNotFound = new SlackChannelNotFound({
  message: "That Slack channel isn't available to link.",
});

export const linkTaken = new SlackLinkTaken({
  message: "That channel is linked already. Turn that link off first.",
});

export const linkNotPrivate = new SlackLinkNotPrivate({
  message: "A private Slack channel can only be linked to a private channel.",
});

export const linkNotPublic = new SlackLinkNotPublic({
  message: "A public Slack channel can only be linked to a public channel here.",
});

export const zekeChannelNotFound = new ChannelNotFound({ message: "That channel was not found." });

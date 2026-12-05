/**
 * "Auto-sync new channels" (Settings › Slack): the states and words the
 * server, the main process and the window share. This file imports
 * nothing, so the window can use it without pulling in Effect. The rules
 * are the header of `packages/db/src/slack/slackAutoSync.ts`.
 */

/** What auto-sync did with one Slack channel (`slack_auto_syncs.state`). */
export const slackAutoSyncStates = [
  "joined",
  "synced",
  "held",
  "linked",
  "skipped",
  "removing",
  "removed",
] as const;

export type SlackAutoSyncState = (typeof slackAutoSyncStates)[number];

/**
 * Why a Slack channel counted as new: a public channel created after
 * auto-sync was on (`new-public`), or one the person who connected the
 * workspace created or joined after then, private ones included
 * (`connector`).
 */
export const slackAutoSyncReasons = ["new-public", "connector"] as const;

export type SlackAutoSyncReason = (typeof slackAutoSyncReasons)[number];

/**
 * Why a channel that would sync waits for an owner or admin: its name is
 * taken in Zeke (`name-taken`), or Zeke can make no channel name of its
 * Slack name (`name-unusable`: a name of letters Zeke's names do not take,
 * which would become the generic `slack-channel`, so unrelated channels
 * would clash or merge).
 */
export const slackAutoSyncHeldReasons = ["name-taken", "name-unusable"] as const;

export type SlackAutoSyncHeldReason = (typeof slackAutoSyncHeldReasons)[number];

/** The line the tab shows under a held channel whose name is taken: `name` is the Zeke channel's name. */
export const slackAutoSyncHeldLine = (name: string) => `#${name} already exists in Zeke.`;

/** The line under a held channel Zeke can make no name of: `slackName` is Slack's name. */
export const slackAutoSyncUnusableLine = (slackName: string) =>
  `#${slackName} has no name Zeke can use. Create it under a name you type.`;

/** The line under a held channel, by why it is held. */
export const slackAutoSyncHeldLineOf = (
  held: { readonly reason: SlackAutoSyncHeldReason; readonly name: string },
  slackName: string,
) =>
  held.reason === "name-taken"
    ? slackAutoSyncHeldLine(held.name)
    : slackAutoSyncUnusableLine(slackName);

/**
 * How many names of the people who would newly see a held private
 * channel's Slack history ("Link to it") the list carries; the count is
 * always whole.
 */
export const slackAutoSyncNewlySeeNamesMax = 20;

/** The confirmation "Link to it" asks for a held private channel: `count` people, by name. */
export const slackAutoSyncNewlySeeLine = (count: number, channelName: string) =>
  count === 1
    ? `1 person will see #${channelName}'s Slack history.`
    : `These ${count} people will see #${channelName}'s Slack history.`;

/**
 * How many messages after the link Undo looks through for one written
 * from Zeke: past it, without finding one, Undo is no longer offered
 * (Zeke cannot say without walking the whole channel).
 */
export const slackAutoSyncUndoWalk = 1000;

/** The most held channels, and the most channels synced automatically, the list answers. */
export const slackAutoSyncListMax = 100;

/**
 * "Auto-sync new channels" (Settings › Slack): the states and words the
 * server, the main process and the window share. This file imports
 * nothing, so the window can use it without pulling in Effect. The rules
 * are the header of `packages/db/src/slackAutoSync.ts`.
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

/** Why a channel that would sync waits for an owner or admin: its name is taken in Zeke. */
export const slackAutoSyncHeldReasons = ["name-taken"] as const;

export type SlackAutoSyncHeldReason = (typeof slackAutoSyncHeldReasons)[number];

/** The line the tab shows under a held channel: `name` is the Zeke channel's name. */
export const slackAutoSyncHeldLine = (name: string) => `#${name} already exists in Zeke.`;

/**
 * How many messages after the link Undo looks through for one written
 * from Zeke: past it, without finding one, Undo is no longer offered
 * (Zeke cannot say without walking the whole channel).
 */
export const slackAutoSyncUndoWalk = 1000;

/** The most held channels, and the most channels synced automatically, the list answers. */
export const slackAutoSyncListMax = 100;

import { channelNameFromSlack, channelNameMaxLength } from "@zeke/shared/channelNames";
import type { SlackWorkspace } from "./useSlack.ts";

/**
 * The window's rules and words for "Auto-sync new channels" (Settings ›
 * Slack): how long a channel auto-sync linked is tagged "New from Slack",
 * the name "Create new" starts from, and the switch's line.
 */

/** How long a channel auto-sync linked shows "New from Slack" on the Channels tab. */
export const newFromSlackMillis = 7 * 24 * 60 * 60 * 1000;

/** Whether a channel auto-sync linked at `at` (ISO 8601) is still "New from Slack" at `now`. */
export const isNewFromSlack = (at: string, now: Date = new Date()) => {
  const linkedAt = Date.parse(at);
  return Number.isFinite(linkedAt) && now.getTime() - linkedAt < newFromSlackMillis;
};

/**
 * The name "Create new" offers first for a held channel
 * whose name `taken` is: the same with "-2", within a channel name's
 * length. The admin can type any other.
 */
export const suggestedNewName = (taken: string) => {
  const suffix = "-2";
  return `${channelNameFromSlack(taken).slice(0, channelNameMaxLength - suffix.length)}${suffix}`;
};

/**
 * What the "New Slack channels" row says. To an owner or admin (`canChange`),
 * both rules and that it is on by default; to anyone else, whether it is on
 * and who decides.
 */
export const autoSyncLine = ({
  on,
  canChange,
  connectedByName,
}: {
  on: boolean;
  canChange: boolean;
  connectedByName: string | null;
}) => {
  if (!canChange) {
    return on
      ? "New Slack channels get a channel in Zeke by themselves. Managed by admins."
      : "Off. Managed by admins.";
  }
  const connector = connectedByName ?? "the person who connected Slack";
  return `Every new public channel in Slack, and every channel ${connector} creates or joins there, private ones too, gets a channel in Zeke by itself. On by default.`;
};

/**
 * The line saying how many held private channels the list leaves out:
 * only an owner or admin in one in Slack may decide it.
 */
export const heldPrivateUnseenLine = (count: number) =>
  count === 1
    ? "1 held private channel you aren't in waits. Only an owner or admin in it in Slack can decide it."
    : `${count} held private channels you aren't in wait. Only an owner or admin in them in Slack can decide them.`;

type AutoSyncView = NonNullable<SlackWorkspace["autoSync"]>;
type AutoSyncChannel = AutoSyncView["held"][number];
type AutoSyncFailure = AutoSyncView["failures"][number];

/** Whether a held channel waits because a Zeke channel already has its name. */
export const isNameClash = (row: Pick<AutoSyncChannel, "autoSync">): boolean =>
  row.autoSync?.state !== "held" || row.autoSync.reason === "name-taken";

/**
 * The held band's heading: "1 new Slack channel held for name clash", or
 * how many, and "waiting for you" when any waits for another reason (Zeke
 * can make no name of theirs).
 */
export const heldHeading = (held: ReadonlyArray<Pick<AutoSyncChannel, "autoSync">>): string => {
  const count = held.length;
  const channels = count === 1 ? "1 new Slack channel" : `${count} new Slack channels`;
  if (!held.every(isNameClash)) {
    return `${channels} waiting for you`;
  }
  return count === 1 ? `${channels} held for name clash` : `${channels} held for name clashes`;
};

/** The explanatory line directly under {@link heldHeading}, matching its reason check. */
export const heldLine = (held: ReadonlyArray<Pick<AutoSyncChannel, "autoSync">>): string => {
  const count = held.length;
  if (!held.every(isNameClash)) {
    return count === 1
      ? "This new Slack channel waits until you choose how to bring it into Zeke."
      : "These new Slack channels wait until you choose how to bring them into Zeke.";
  }
  return count === 1
    ? "A channel in Zeke already has its name, so it waits until you choose."
    : "Channels in Zeke already have their names, so they wait until you choose.";
};

/** Undo on one row of the Channels tab, as {@link undoStateOf} answers it. */
export interface UndoState {
  /** Whether Undo may still work for the person: the list's word alone (the tab's pages never carry it). */
  readonly canUndo: boolean;
  /** A decision on it is out, or waits for the list's reload. */
  readonly busy: boolean;
  /** Its Undo that failed, if any. */
  readonly failure: AutoSyncFailure | undefined;
}

/**
 * Undo on the Channels tab's row of Slack channel `rowId`, from auto-sync's
 * list (`null` while the main process holds none). Only an Undo's failure
 * counts: a held channel's failed Link, Create or Dismiss belongs to its
 * row in the held channels band.
 */
export const undoStateOf = (list: AutoSyncView | null, rowId: string): UndoState => {
  if (list === null) {
    return { canUndo: false, busy: false, failure: undefined };
  }
  const synced = list.synced.find((row) => row.id === rowId)?.autoSync;
  return {
    canUndo: synced?.state === "synced" && synced.canUndo === true,
    busy: list.deciding.includes(rowId) || list.outdated.includes(rowId),
    failure: list.failures.find(
      (failure) => failure.slackChannelId === rowId && failure.action.kind === "undo",
    ),
  };
};

import type { ConnectionActivityView } from "../../connectionsIpc.ts";
import { windowLocale } from "./days.ts";
import { studioProviderLabels } from "./studioModels.ts";

/** The words of a connected app's activity. */

type Outcome = ConnectionActivityView["outcome"];

export const outcomeWords: Readonly<Record<Outcome, string>> = {
  under_way: "Under way",
  allowed: "Allowed",
  approved: "You allowed it",
  declined: "You declined",
  blocked: "Blocked",
  expired: "Expired",
  failed: "Failed",
  unknown: "Unknown",
};

type Happened = Pick<ConnectionActivityView, "outcome" | "failure">;

const failureWords = ({ failure }: Happened, app: string): string => {
  switch (failure) {
    case "signed_out":
      return `You were signed out of ${app}`;
    case "unreachable":
      return `${app} couldn’t be reached`;
    case "tool_gone":
      return `${app} no longer has this tool`;
    case "app_error":
      return `${app} answered with an error`;
    case null:
      return "It didn’t go through";
  }
  return failure satisfies never;
};

/** What became of it, in a sentence or two. */
export const resultWords = (entry: Happened, app: string): string => {
  switch (entry.outcome) {
    case "under_way":
      return `${app} hasn’t answered yet.`;
    case "allowed":
      return "It went through without asking you.";
    case "approved":
      return "It went through after you allowed it.";
    case "declined":
      return "You declined. Nothing was done.";
    case "blocked":
      return "Your settings don’t allow it. Nothing was done.";
    case "expired":
      return `The question closed before anything went to ${app}. Nothing was done.`;
    case "failed":
      return entry.failure === "app_error" || entry.failure === null
        ? `${failureWords(entry, app)}.`
        : `${failureWords(entry, app)}. Nothing was done.`;
    case "unknown":
      return `It may or may not have gone through. Look in ${app} before you try again.`;
  }
  return entry.outcome satisfies never;
};

/** "Claude Code in Double charges in checkout". */
export const agentWords = ({
  provider,
  thread,
}: Pick<ConnectionActivityView, "provider" | "thread">): string =>
  `${studioProviderLabels[provider]} in ${thread === null ? "a deleted thread" : thread.title}`;

/** Under the title: who did it, or what went wrong. */
export const activityLine = (entry: ConnectionActivityView, app: string): string =>
  entry.outcome === "failed"
    ? failureWords(entry, app)
    : entry.outcome === "unknown"
      ? "May or may not have gone through"
      : agentWords(entry);

const timeFormat = new Intl.DateTimeFormat(windowLocale, { hour: "2-digit", minute: "2-digit" });
const dayFormat = new Intl.DateTimeFormat(windowLocale, { day: "numeric", month: "long" });

export const timeWords = (iso: string): string => timeFormat.format(new Date(iso));

/** "Today", "Yesterday", else "28 December": nothing here is older than 30 days. */
const dayWords = (iso: string, now: number): string => {
  const day = new Date(iso).toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  return day === new Date(now).toDateString()
    ? "Today"
    : day === yesterday.toDateString()
      ? "Yesterday"
      : dayFormat.format(new Date(iso));
};

export interface ActivityDay {
  readonly title: string;
  readonly entries: ReadonlyArray<ConnectionActivityView>;
}

/** `entries`, newest first, under the days of this computer's time zone. */
export const daysOf = (
  entries: ReadonlyArray<ConnectionActivityView>,
  now: number,
): ReadonlyArray<ActivityDay> =>
  [...Map.groupBy(entries, (entry) => dayWords(entry.startedAt, now))].map(([title, ofDay]) => ({
    title,
    entries: ofDay,
  }));

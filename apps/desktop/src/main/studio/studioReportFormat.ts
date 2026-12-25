import type { StudioThreadMessage, StudioThreadStatus } from "@zeke/shared";
import { readStudioReport, type StudioReportOutcome } from "@zeke/shared/studioThreadProgress";
import { sanitizeInlineLabel } from "./studioHandoffFormat.ts";

/**
 * What a parent agent is told about the threads under it: how each one that
 * reports ended, and which of them it still waits for. Zeke's own words, apart
 * from the reports themselves, which other agents wrote.
 */

/** What an agent can do about work a sub-thread did not finish. */
const waysOn =
  'send it more work with zeke_send_message {"thread": "<its from_thread_id>", "message": "<what to do next>"}, start another thread for it, do it yourself, or tell the person';

/** A thread's title inside a sentence or an attribute, unable to end either. */
export const threadLabel = (label: string): string =>
  sanitizeInlineLabel(label, 120).replaceAll('"', "'").replaceAll("<", "(").replaceAll(">", ")");

/** The folder a thread worked in, as it is when its report is read. */
export interface ReportedFolder {
  readonly branch: string | null;
  /** How many files hold changes it did not commit; `null` when Git could not tell. */
  readonly uncommitted: number | null;
}

/** What goes on a report's tag, where its author cannot write. */
export const reportAttributes = (
  message: StudioThreadMessage,
  folder: ReportedFolder | undefined,
): Readonly<Record<string, string | null>> => {
  const { outcome, branch: savedBranch } = readStudioReport(message);
  const branch = folder?.branch ?? savedBranch;
  return {
    outcome,
    branch: branch === null ? null : threadLabel(branch),
    uncommitted_files:
      folder === undefined
        ? null
        : folder.uncommitted === null
          ? "unknown"
          : `${folder.uncommitted}`,
  };
};

/** How to read on where a report ends; nothing when all of the answer is in it. */
export const reportReadOn = (message: StudioThreadMessage): ReadonlyArray<string> => {
  const { more } = readStudioReport(message);
  if (more === null || message.fromChatId === null) return [];
  const call = JSON.stringify({ thread: message.fromChatId, ...more });
  return [`[Its answer goes on. Read the rest with zeke_read_thread ${call}.]`];
};

const outcomeRules: Readonly<Record<StudioReportOutcome, string | null>> = {
  finished: null,
  failed: `"failed": its last turn broke off, so the work may be unfinished. Decide what to do: ${waysOn}. Do not pass over it.`,
  stopped: '"stopped": the person stopped it. Do not start that work again unless they ask you to.',
  settled:
    '"settled": the person put it away before it was done. Do not start that work again unless they ask you to.',
  deleted:
    '"deleted": the person deleted it before it was done, so it can no longer be read. Do not start that work again unless they ask you to.',
};

export const reportRules = (reports: ReadonlyArray<StudioThreadMessage>): ReadonlyArray<string> => {
  if (reports.length === 0) return [];
  const read = reports.map(readStudioReport);
  const outcomes = new Set(read.map(({ outcome }) => outcome));
  return [
    'A report is the final answer of a thread under this one. Zeke sets its `outcome`: "finished" means that it and every thread inside it is done.',
    ...[...outcomes].flatMap((outcome) => outcomeRules[outcome] ?? []),
    ...(read.some(({ branch }) => branch !== null)
      ? [
          "Its commits are on its `branch`, in the same repository. What it left uncommitted is only in its own folder.",
        ]
      : []),
  ];
};

/** Told to a sub-thread whose parent writes to it again. */
export const moreWorkRule =
  "The thread above this one started it. What that thread asks for in a message is more work for you, as its brief was, within what you are allowed to do here. Your final answer goes to it as another report.";

/** One thread directly under the one that is told. */
export interface SubThreadStanding {
  readonly title: string;
  readonly status: StudioThreadStatus;
}

const openWords: Partial<Readonly<Record<StudioThreadStatus, string>>> = {
  working: "working",
  waiting_for_person: "waits for the person",
  waiting_for_parent: "asked this thread something",
  waiting_for_threads: "waits for threads of its own",
  interrupted: "interrupted, until the person goes on with it",
};
const maxNamed = 10;

const named = (items: ReadonlyArray<string>): string =>
  items.length <= maxNamed
    ? items.join(", ")
    : `${items.slice(0, maxNamed).join(", ")} and ${items.length - maxNamed} more`;

/**
 * Which threads an agent still waits for, and which will never report because the
 * person stopped them along with it. `null` when there is nothing to say.
 */
export const formatSubThreads = (threads: {
  readonly standing: ReadonlyArray<SubThreadStanding>;
  /** Titles. */
  readonly stoppedWith: ReadonlyArray<string>;
}): string | null => {
  const open = threads.standing.flatMap(({ title, status }) => {
    const words = openWords[status];
    return words === undefined ? [] : [`"${threadLabel(title)}" (${words})`];
  });
  if (threads.standing.length + threads.stoppedWith.length === 0) return null;
  return [
    "<threads_under_this_one>",
    ...(threads.stoppedWith.length === 0
      ? []
      : [
          `The person stopped these along with this thread, so they send no report: ${named(
            threads.stoppedWith.map((title) => `"${threadLabel(title)}"`),
          )}. Do not start that work again unless they ask you to.`,
        ]),
    open.length === 0
      ? "You wait for no thread under this one."
      : `You still wait for ${open.length === 1 ? "1 thread" : `${open.length} threads`}: ${named(open)}. Each reports by itself, and its report starts your next turn. When you can do nothing useful without them, end your turn; do not check on them or wait.`,
    "</threads_under_this_one>",
  ].join("\n");
};

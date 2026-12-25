import type { StudioProject, StudioThreadCounts } from "@zeke/shared";
import {
  addStudioThreadToCounts,
  isStudioThreadDone as isThreadDone,
  needsStudioApproval,
  noStudioThreadCounts,
  type StudioThreadState,
  studioThreadStateOf,
} from "@zeke/shared/studioThreadProgress";
import type { StudioPausedTalk } from "@zeke/shared/studioThreadTalks";
import type { StudioChatSummary, StudioRunWait } from "../../studioIpc.ts";
import {
  addStudioNeeds,
  noStudioNeeds,
  studioNeedsAnything,
  type StudioNeedsYou,
  studioNeedsYou,
  studioNeedsYouWords,
} from "./studioProjects.ts";
import { isStudioTalkPaused } from "./studioSentMail.ts";
import { isStudioLimitWait, sameStudioRunWait, studioRunWaitText } from "./studioRunWaitWords.ts";
import type { StudioStoreState } from "./studioStoreTypes.ts";

export type { StudioThreadState };

/**
 * Studio's threads as trees, from the flat list the window already holds.
 * Pure, and safe on any data: a thread whose parent is gone or settled still
 * has a place, a circle of parents is cut open, and nothing recurses, since
 * trees may be any depth.
 */

export interface StudioThreadNode {
  readonly summary: StudioChatSummary;
  readonly state: StudioThreadState;
  /** What its queued run waits for; `null` when nothing keeps it. */
  readonly wait: StudioRunWait | null;
  /** Messages for it that wait until the person is there. */
  readonly heldMail: number;
  /** It and another thread wait for the person to say whether to keep going. */
  readonly isPaused: boolean;
  /** An agent is at work in it or inside it, or about to be: one that waits its turn is not. */
  readonly isWorking: boolean;
  /** The threads directly inside it, the one started first at the top. */
  readonly children: ReadonlyArray<StudioThreadNode>;
  /** How everything inside it is doing, at every depth, without itself. */
  readonly inside: StudioThreadCounts;
  /** What it and everything inside it need from the person. */
  readonly needs: StudioNeedsYou;
  /** When it or anything inside it last changed. */
  readonly changedAt: string;
}

/** Where a thread shows in a list with one level inside each main thread. */
export interface StudioThreadPlace {
  readonly mainId: string;
  /** The thread it shows directly inside, at any depth; `null` for a main thread. */
  readonly parentId: string | null;
  /** The row that stands for it: its own, or its ancestor's directly inside the main thread. */
  readonly rowId: string;
}

export interface StudioThreadForest {
  /** Top-level threads, the tree that changed last at the top. */
  readonly mains: ReadonlyArray<StudioThreadNode>;
  /** Every thread, at any depth. */
  readonly byId: ReadonlyMap<string, StudioThreadNode>;
  readonly places: ReadonlyMap<string, StudioThreadPlace>;
}

/** Whether an agent is at a run now: one that is queued or waits for an approval stands still. */
export const isStudioRunAtWork = (status: StudioChatSummary["activeRunStatus"]): boolean =>
  status === "starting" || status === "running" || status === "cancelling";

const stateOf = (summary: StudioChatSummary): StudioThreadState => {
  const { activeRunStatus: active, mail } = summary;
  return studioThreadStateOf({
    isSettled: false,
    needsApproval: needsStudioApproval(
      active === null ? [] : [active],
      summary.pendingApprovalCount > 0,
    ),
    isAtWork: isStudioRunAtWork(active),
    hasWorkWaiting:
      active === "queued" || (mail?.hasPending === true && mail.isHeldByStop !== true),
    isHeldByStop: mail?.isHeldByStop === true,
    hasOpenQuestion: mail !== undefined && (mail.questionsForPerson > 0 || mail.awaitsThread),
    hasPausedMessage: mail?.hasPausedMessage === true,
    lastRunStatus: summary.hasInterruptedRun ? "interrupted" : (summary.lastRunStatus ?? null),
  });
};

/** Whether a thread's own part is done and nothing inside it is still open. */
export const isStudioThreadDone = (node: Pick<StudioThreadNode, "state" | "inside">): boolean =>
  isThreadDone(node.state, node.inside.open);

const countsOf = (children: ReadonlyArray<StudioThreadNode>): StudioThreadCounts => {
  if (children.length === 0) return noStudioThreadCounts;
  const sum = { ...noStudioThreadCounts };
  for (const { state, inside } of children) addStudioThreadToCounts(sum, state, inside);
  return sum;
};

const isOlder = (one: StudioChatSummary, other: StudioChatSummary): boolean =>
  one.chat.createdAt === other.chat.createdAt
    ? one.chat.chatId < other.chat.chatId
    : one.chat.createdAt < other.chat.createdAt;

const byAge = (one: StudioChatSummary, other: StudioChatSummary): number =>
  isOlder(one, other) ? -1 : 1;

/**
 * Each thread's parent among the ones listed. One whose own parent is
 * settled or gone sits inside the next thread above that is listed, or else
 * its main thread; with none it is a main thread. In a circle, the oldest is the main thread.
 */
const parentsOf = (
  summaries: ReadonlyMap<string, StudioChatSummary>,
): ReadonlyMap<string, string | null> => {
  const parents = new Map<string, string | null>();
  for (const [chatId, { chat, insideChatId = null }] of summaries) {
    const above =
      chat.parentChatId === null ? [] : [chat.parentChatId, insideChatId, chat.rootChatId];
    const parent = above.find((id) => id !== null && id !== chatId && summaries.has(id));
    parents.set(chatId, parent ?? null);
  }
  const checked = new Set<string>();
  for (const start of summaries.keys()) {
    const path = new Set<string>();
    let at: string | null = start;
    while (at !== null && !checked.has(at) && !path.has(at)) {
      path.add(at);
      at = parents.get(at) ?? null;
    }
    if (at !== null && path.has(at)) {
      let oldest = summaries.get(at);
      for (let next = parents.get(at) ?? null; next !== null && next !== at;) {
        const summary = summaries.get(next);
        if (summary !== undefined && (oldest === undefined || isOlder(summary, oldest))) {
          oldest = summary;
        }
        next = parents.get(next) ?? null;
      }
      if (oldest !== undefined) parents.set(oldest.chat.chatId, null);
    }
    for (const chatId of path) checked.add(chatId);
  }
  return parents;
};

const sameItems = <T>(one: ReadonlyArray<T>, other: ReadonlyArray<T>): boolean =>
  one.length === other.length && one.every((item, index) => item === other[index]);

const noChildren: ReadonlyArray<StudioThreadNode> = [];

/** What the window knows of threads besides their summaries, by thread. */
export interface StudioThreadSignals {
  readonly heldMail: Readonly<Record<string, number>>;
  readonly waits: ReadonlyMap<string, StudioRunWait>;
  readonly pausedTalks: ReadonlyArray<StudioPausedTalk>;
}

const noSignals: StudioThreadSignals = { heldMail: {}, waits: new Map(), pausedTalks: [] };

/**
 * The trees of `chats`. A thread in `previous` that did not change, inside
 * either, keeps its node, so a row drawn from one redraws only when it must.
 */
export const growStudioThreadForest = (
  chats: ReadonlyArray<StudioChatSummary>,
  previous?: StudioThreadForest,
  signals: StudioThreadSignals = noSignals,
): StudioThreadForest => {
  const summaries = new Map(chats.map((summary) => [summary.chat.chatId, summary]));
  const parents = parentsOf(summaries);
  const childrenOf = new Map<string, Array<StudioChatSummary>>();
  const order: Array<{ readonly summary: StudioChatSummary; readonly place: StudioThreadPlace }> =
    [];
  for (const [chatId, summary] of summaries) {
    const parentId = parents.get(chatId) ?? null;
    if (parentId === null) {
      order.push({ summary, place: { mainId: chatId, parentId: null, rowId: chatId } });
      continue;
    }
    const siblings = childrenOf.get(parentId);
    if (siblings === undefined) childrenOf.set(parentId, [summary]);
    else siblings.push(summary);
  }
  const mainCount = order.length;
  for (const siblings of childrenOf.values()) siblings.sort(byAge);

  // Parents before what is inside them; read backwards below, it is the other way round.
  for (let index = 0; index < order.length; index += 1) {
    const above = order[index];
    if (above === undefined) break;
    const parentId = above.summary.chat.chatId;
    for (const summary of childrenOf.get(parentId) ?? []) {
      const { mainId } = above.place;
      const rowId = index < mainCount ? summary.chat.chatId : above.place.rowId;
      order.push({ summary, place: { mainId, parentId, rowId } });
    }
  }

  const byId = new Map<string, StudioThreadNode>();
  const places = new Map<string, StudioThreadPlace>();
  for (const { summary, place } of order.toReversed()) {
    const { chatId } = summary.chat;
    places.set(chatId, place);
    const children =
      childrenOf.get(chatId)?.flatMap((child) => byId.get(child.chat.chatId) ?? []) ?? noChildren;
    const before = previous?.byId.get(chatId);
    const heldMail = signals.heldMail[chatId] ?? 0;
    const isPaused =
      summary.mail?.hasPausedMessage === true || isStudioTalkPaused(signals.pausedTalks, chatId);
    const wait = summary.activeRunStatus === "queued" ? (signals.waits.get(chatId) ?? null) : null;
    if (
      before?.summary === summary &&
      before.heldMail === heldMail &&
      before.isPaused === isPaused &&
      sameStudioRunWait(before.wait, wait) &&
      sameItems(before.children, children)
    ) {
      byId.set(chatId, before);
      continue;
    }
    const state = stateOf(summary);
    let needs = studioNeedsYou(summary, heldMail, isPaused);
    let changedAt = summary.chat.updatedAt;
    let isWorking = state === "running" || (summary.activeRunStatus === "queued" && wait === null);
    for (const child of children) {
      isWorking ||= child.isWorking;
      needs = addStudioNeeds(needs, child.needs);
      if (child.changedAt > changedAt) changedAt = child.changedAt;
    }
    byId.set(chatId, {
      summary,
      state,
      wait,
      heldMail,
      isPaused,
      isWorking,
      children,
      inside: countsOf(children),
      needs,
      changedAt,
    });
  }

  const mains = order
    .slice(0, mainCount)
    .flatMap(({ summary }) => byId.get(summary.chat.chatId) ?? [])
    .toSorted((one, other) =>
      one.changedAt === other.changedAt
        ? one.summary.chat.chatId < other.summary.chat.chatId
          ? -1
          : 1
        : one.changedAt > other.changedAt
          ? -1
          : 1,
    );
  return { mains, byId, places };
};

type StudioThreadSource = Pick<
  StudioStoreState,
  "chats" | "heldMailByChat" | "pausedTalks" | "activeRuns" | "runWaits"
>;

/** What each thread's first unfinished run waits for. */
const waitsOf = ({
  activeRuns,
  runWaits,
}: StudioThreadSource): ReadonlyMap<string, StudioRunWait> => {
  if (Object.keys(runWaits).length === 0) return noSignals.waits;
  const waits = new Map<string, StudioRunWait>();
  const seen = new Set<string>();
  for (const { chatId, runId, status } of activeRuns) {
    const wait = seen.has(chatId) || status !== "queued" ? undefined : runWaits[runId];
    if (wait !== undefined) waits.set(chatId, wait);
    seen.add(chatId);
  }
  return waits;
};

const sameWaits = (
  one: ReadonlyMap<string, StudioRunWait>,
  other: ReadonlyMap<string, StudioRunWait>,
): boolean =>
  one === other ||
  (one.size === other.size &&
    [...one].every(([chatId, wait]) => sameStudioRunWait(other.get(chatId), wait)));

let latest: {
  readonly source: StudioThreadSource;
  readonly waits: ReadonlyMap<string, StudioRunWait>;
  readonly forest: StudioThreadForest;
} | null = null;

/**
 * The trees of the window's list, worked out once however many parts of the
 * window ask. `useStudioStore((s) => studioThreadForestOf(s).byId.get(id))`
 * redraws its caller only when that thread, or one inside it, changes.
 */
export const studioThreadForestOf = (source: StudioThreadSource): StudioThreadForest => {
  const before = latest?.source;
  const isSameList =
    before?.chats === source.chats &&
    before.heldMailByChat === source.heldMailByChat &&
    before.pausedTalks === source.pausedTalks;
  if (
    latest !== null &&
    isSameList &&
    before.activeRuns === source.activeRuns &&
    before.runWaits === source.runWaits
  ) {
    return latest.forest;
  }
  const waits = waitsOf(source);
  const forest =
    latest !== null && isSameList && sameWaits(latest.waits, waits)
      ? latest.forest
      : growStudioThreadForest(source.chats, latest?.forest, {
          heldMail: source.heldMailByChat,
          waits,
          pausedTalks: source.pausedTalks,
        });
  const { chats, heldMailByChat, pausedTalks, activeRuns, runWaits } = source;
  latest = { source: { chats, heldMailByChat, pausedTalks, activeRuns, runWaits }, waits, forest };
  return forest;
};

/**
 * The thread to go back to from `chatId`: the one it shows inside in the sidebar
 * and the Threads pane. A settled one is in no tree, but still knows where it was;
 * its parent, or else its main thread, is there to go to only while it is listed.
 */
export const studioParentIdOf = (
  state: StudioThreadSource & Pick<StudioStoreState, "chatPages" | "settledChats">,
  chatId: string | null,
): string | null => {
  if (chatId === null) return null;
  const { byId, places } = studioThreadForestOf(state);
  const place = places.get(chatId);
  if (place !== undefined) return place.parentId;
  const chat =
    state.chatPages[chatId]?.chat ??
    state.settledChats?.find((settled) => settled.chatId === chatId);
  const above = [chat?.parentChatId, chat?.rootChatId];
  return above.find((id) => id != null && id !== chatId && byId.has(id)) ?? null;
};

/**
 * The main threads of each active project that has any, and under `null` those
 * in none. All at once, for looking a project up per thread adds up in a long list.
 */
export const studioMainThreadsByProject = (
  { mains }: StudioThreadForest,
  projects: ReadonlyArray<StudioProject>,
): ReadonlyMap<string | null, ReadonlyArray<StudioThreadNode>> => {
  const active = new Set(projects.map(({ projectId }) => projectId));
  return Map.groupBy(mains, ({ summary: { chat } }) =>
    chat.projectId !== null && active.has(chat.projectId) ? chat.projectId : null,
  );
};

/**
 * Whether "Show N more" must leave a main thread in sight: something in its
 * tree is at work, waits, or needs the person.
 */
export const isStudioTreeAtWork = ({ state, inside, needs }: StudioThreadNode): boolean =>
  state === "running" ||
  state === "queued" ||
  state === "waiting" ||
  inside.open > 0 ||
  studioNeedsAnything(needs);

/** What the threads inside one need from the person, without the thread itself. */
export const studioNeedsInside = ({ children }: StudioThreadNode): StudioNeedsYou =>
  children.reduce<StudioNeedsYou>((sum, child) => addStudioNeeds(sum, child.needs), noStudioNeeds);

/** What shows under a main thread: its rows, and the ones behind "3 done". */
export interface StudioThreadsInside {
  /** At work, waiting, or at rest without having finished; started first at the top. */
  readonly rows: ReadonlyArray<StudioThreadNode>;
  /** Done, and nothing inside needs the person; finished last at the top. */
  readonly done: ReadonlyArray<StudioThreadNode>;
}

const allRowsInside = ({ children }: StudioThreadNode): StudioThreadsInside => {
  const isDone = (node: StudioThreadNode) =>
    isStudioThreadDone(node) && !studioNeedsAnything(node.needs);
  return {
    rows: children.filter((node) => !isDone(node)),
    done: children
      .filter(isDone)
      .toSorted((one, other) =>
        one.changedAt === other.changedAt ? 0 : one.changedAt > other.changedAt ? -1 : 1,
      ),
  };
};

/**
 * The same as a main thread shows them. Folded, only what needs the person
 * and the rows in `kept` stay: the open thread's, and one being renamed.
 */
export const studioThreadsInside = (
  main: StudioThreadNode,
  options: { readonly folded: boolean; readonly kept: ReadonlySet<string> },
): StudioThreadsInside => {
  const all = allRowsInside(main);
  if (!options.folded) return all;
  const isKept = (node: StudioThreadNode) => options.kept.has(node.summary.chat.chatId);
  return {
    rows: [
      ...all.rows.filter((node) => isKept(node) || studioNeedsAnything(node.needs)),
      ...all.done.filter(isKept),
    ],
    done: [],
  };
};

/** "2 threads", for sentences about what is inside a thread. */
export const studioThreadCountWords = (count: number): string =>
  count === 1 ? "1 thread" : `${count} threads`;

type StudioLineTone =
  "working" | "approval" | "answer" | "interrupted" | "failed" | "messages" | "quiet";

export interface StudioLinePart {
  readonly words: string;
  readonly tone: StudioLineTone;
}

/** What a row's second line says before its detail, and in which colour. */
export interface StudioThreadLine extends StudioLinePart {
  /** A longer way to say it, for a tooltip. */
  readonly title: string | null;
  /** What else there is to say, after it: about the threads inside. */
  readonly more: StudioLinePart | null;
  /** Whether the line is only about the thread itself and short, so its repo or model may follow. */
  readonly isOwn: boolean;
}

const ownPart = (words: string, tone: StudioLineTone = "quiet"): StudioLinePart => ({
  words,
  tone,
});

const ownNeedPart = ({ summary, heldMail, isPaused }: StudioThreadNode): StudioLinePart | null => {
  const needs = studioNeedsYou(summary, heldMail, isPaused);
  if (needs.approvals > 0 || summary.activeRunStatus === "waiting_approval") {
    return ownPart("Needs approval", "approval");
  }
  if (needs.questions > 0) return ownPart("Needs an answer", "answer");
  if (needs.interrupted > 0) return ownPart("Interrupted", "interrupted");
  if (needs.failed > 0) return ownPart("Failed", "failed");
  if (needs.messages > 0) return ownPart("Message waiting", "messages");
  return needs.paused > 0 ? ownPart("Paused", "messages") : null;
};

const ownStatePart = ({ summary, state, wait }: StudioThreadNode): StudioLinePart | null => {
  switch (state) {
    case "running":
      return summary.activeRunStatus === "cancelling"
        ? ownPart("Stopping…")
        : ownPart("Working", "working");
    case "queued":
      return ownPart(wait === null ? "Queued" : "Waiting");
    case "waiting":
      return ownPart("Waiting for an answer");
    case "stopped":
      // A main thread's own conversation says how its last run ended.
      return summary.chat.parentChatId === null ? null : ownPart("Stopped");
    default:
      return null;
  }
};

/** "1 needs an answer", "2 interrupted", or "3 need you" for a mix. */
const needsPart = (needs: StudioNeedsYou, suffix: string): StudioLinePart => {
  const kinds = [
    { count: needs.approvals, one: "needs approval", many: "need approval", tone: "approval" },
    { count: needs.questions, one: "needs an answer", many: "need an answer", tone: "answer" },
    { count: needs.interrupted, one: "interrupted", many: "interrupted", tone: "interrupted" },
    { count: needs.failed, one: "failed", many: "failed", tone: "failed" },
    { count: needs.messages, one: "message waiting", many: "messages waiting", tone: "messages" },
    { count: needs.paused, one: "paused", many: "paused", tone: "messages" },
  ] as const;
  const present = kinds.filter((kind) => kind.count > 0);
  const first = present[0] ?? kinds[0];
  const count = present.reduce((sum, kind) => sum + kind.count, 0);
  const words = present.length > 1 ? "need you" : count === 1 ? first.one : first.many;
  return { words: `${count} ${words}${suffix}`, tone: first.tone };
};

/** What a thread that needs nothing from the person is at, or waits for. */
const restingLine = (node: StudioThreadNode): StudioThreadLine | null => {
  if (node.inside.open > 0 && node.state !== "running" && node.state !== "queued") {
    const words = `Waiting for ${studioThreadCountWords(node.inside.open)}`;
    return { words, tone: "quiet", title: null, more: null, isOwn: false };
  }
  const state = ownStatePart(node);
  const title = node.wait === null ? null : studioRunWaitText(node.wait);
  if (state !== null && title !== null && isStudioLimitWait(node.wait)) {
    // It can last for hours, so the row says which AI and until when, in place of its detail.
    return { ...state, words: title, title, more: null, isOwn: false };
  }
  return state === null ? null : { ...state, title, more: null, isOwn: true };
};

/**
 * A thread's state in a few words, for a row that has the ones inside it in
 * sight under it: they say themselves what they need and are at.
 */
export const studioThreadOwnLine = (node: StudioThreadNode): StudioThreadLine | null => {
  const need = ownNeedPart(node);
  return need === null ? restingLine(node) : { ...need, title: null, more: null, isOwn: true };
};

/**
 * A thread's state in a few words, from it and everything inside it: what
 * needs the person first, then what is at work, then what it waits for;
 * `null` at rest. A main thread counts itself in with the ones inside it; a
 * row inside one says its own need, then what is deeper.
 */
export const studioThreadLine = (
  node: StudioThreadNode,
  row: "main" | "inside",
): StudioThreadLine | null => {
  const { inside } = node;
  const suffix = row === "main" ? "" : " inside";
  const running = inside.running + (row === "main" && node.state === "running" ? 1 : 0);
  const working: StudioLinePart | null =
    inside.running > 0 ? { words: `${running} working${suffix}`, tone: "working" } : null;
  const own = ownNeedPart(node);
  const needsInside = studioNeedsInside(node);
  const deeper = !studioNeedsAnything(needsInside)
    ? null
    : needsPart(row === "main" ? node.needs : needsInside, suffix);

  const parts =
    deeper !== null
      ? row === "inside" && own !== null
        ? [own, deeper]
        : [deeper, working]
      : [own, working];
  const [first, more] = parts.filter((part) => part !== null);
  if (first !== undefined) {
    return {
      ...first,
      title: null,
      more: more ?? null,
      isOwn: first === own && more === undefined,
    };
  }
  return restingLine(node);
};

/**
 * What a screen reader hears after a row's title: what the thread needs or
 * waits for, then what the ones inside it need and how many are at work.
 * Empty at rest.
 */
export const studioThreadSpokenWords = (node: StudioThreadNode): ReadonlyArray<string> => {
  const own = studioNeedsYou(node.summary, node.heldMail, node.isPaused);
  const alone = own.interrupted > 0 ? "interrupted" : own.failed > 0 ? "failed" : null;
  const inside = studioNeedsYouWords(studioNeedsInside(node));
  return [
    studioNeedsYouWords({ ...own, interrupted: 0, failed: 0 }),
    alone,
    node.wait === null ? null : studioRunWaitText(node.wait).toLowerCase(),
    inside === null ? null : `${inside} inside`,
    node.inside.running === 0
      ? null
      : `${studioThreadCountWords(node.inside.running)} working inside`,
  ].filter((words) => words !== null);
};

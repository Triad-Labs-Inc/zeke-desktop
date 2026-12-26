import type {
  BoardCardContents,
  BoardCardPart,
  BoardSheetPart,
  BoardSlidePart,
} from "@zeke/doc-format/whiteboardCardParts";
import { parseA1Range } from "@zeke/shared/studioSheets";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import type { BoardCard, BoardCardBody, BoardCardChoices, BoardCardPicture } from "../cards.ts";
import {
  type BoardCardAnswer,
  type BoardCardAsker,
  type BoardCardPartsAnswer,
  boardCardMaxParts,
  type BoardCardSource,
} from "./answers.ts";
import {
  type BoardCardMoment,
  type BoardCardNames,
  boardCardOf,
  isLockedCard,
} from "./boardCardWords.ts";

/**
 * What one open whiteboard's cards show, kept here and nowhere else, and
 * gone with the board. The app asks the server (`BoardCardAsker`); this
 * decides what to ask for and when:
 *
 * - The cards the canvas shows, once it has rested a moment: panning over a
 *   hundred cards asks for those it stops at.
 * - One request at a time, of at most 50 cards, and one deck or workbook at
 *   a time after them.
 * - Again each minute while the window shows, when the person comes back to
 *   it, and when the app hears that a card's document or message changed.
 * - A deck or workbook itself only when it was edited since, or another part
 *   of it is wanted; its parts only after its card said it may be opened.
 *
 * Nothing of a card stays once this person may have lost what it shows:
 * the card is let go of as a whole (`#drop`) and asked for anew, and what
 * is on its way for it lands nowhere. That is so for a doc that left the
 * docs list, which holds every doc the person may open; for one the list
 * never held, unless it is on the screen, where it is only asked for
 * again: it may have been shared since the list was read; and for the
 * messages off the screen when channels changed, which are not named.
 */

/** As many as a request takes (`whiteboardCardsMaxTargets`). */
export const cardsPerRequest = 50;
/** The most cards kept up to date: far more than can be read on one screen. */
export const maxNear = 200;
/** The most kept that no longer show; those shown longest ago go first. */
const maxKept = 300;
/** The most decks and workbooks whose drawings are kept once off the screen. */
const maxKeptDrawn = 40;

export const restMs = 150;
/** While the view keeps moving, cards are asked for this often. */
const longestRestMs = 600;
export const refreshMs = 60_000;
/** Coming back to the window asks for what is older than this. */
const freshEnoughMs = 5_000;
const firstRetryMs = 10_000;
/** A document someone is typing in is read again no more often than this. */
const readAgainMs = 10_000;

export type Part = BoardSheetPart & BoardSlidePart;

interface DrawnPart<Picture> {
  readonly part: Part;
  readonly body: BoardCardBody<Picture>;
  /** The edit it was drawn from. */
  readonly editedAt: string;
}

interface Entry<Picture> {
  readonly key: string;
  readonly source: BoardCardSource;
  answer: BoardCardAnswer | null;
  /** When it is asked for next. */
  dueAt: number;
  answeredAt: number;
  failures: number;
  changedAt: number | null;
  contents: BoardCardContents | null;
  readonly drawn: Map<string, DrawnPart<Picture>>;
  /** Until when what is drawn of it stays, whatever was edited meanwhile. */
  readsAgainAt: number;
  /** Each card of it in words, by where it points, until anything above changes. */
  words: WeakMap<WhiteboardCardTarget, { readonly at: string; readonly card: BoardCard<Picture> }>;
}

/** What the docs list says of a doc that a card of it shows too. */
export interface ListedDoc {
  readonly title: string;
  readonly editedAt: string;
}

export type DrawSlide<Picture = BoardCardPicture> = (
  docId: string,
  part: Extract<BoardCardPart, { kind: "slide" }>,
) => Promise<Picture>;

export interface BoardCardsOptions<Picture = BoardCardPicture> {
  readonly zeke: BoardCardAsker;
  /** This board among all the app has open. */
  readonly viewId: string;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly drawSlide: DrawSlide<Picture>;
  readonly ago: BoardCardMoment["ago"];
  readonly now?: () => number;
}

export const sourceOf = (target: WhiteboardCardTarget): BoardCardSource =>
  target.kind === "message"
    ? { kind: "message", channelId: target.channelId, messageId: target.messageId }
    : { kind: target.kind, docId: target.docId };

export const keyOf = (source: BoardCardSource) =>
  source.kind === "message"
    ? `message ${source.channelId} ${source.messageId}`
    : `${source.kind} ${source.docId}`;

export const partOf = (target: WhiteboardCardTarget): Part => {
  if (target.kind === "slides") {
    return target.slideId === undefined ? {} : { slideId: target.slideId };
  }
  if (target.kind !== "sheets") return {};
  const { sheetId, range, chartId } = target;
  if (chartId !== undefined) return { chartId };
  return {
    ...(sheetId === undefined ? {} : { sheetId }),
    ...(range === undefined ? {} : { range }),
  };
};

export const partKeyOf = ({ slideId, sheetId, range, chartId }: Part) =>
  JSON.stringify([slideId, sheetId, range, chartId]);

export const hasParts = ({ kind }: BoardCardSource) => kind === "slides" || kind === "sheets";

/** The last edit of the document or message a card may show; `null` for a card with nothing to show. */
const editOf = (answer: BoardCardAnswer | null): string | null =>
  answer !== null && "card" in answer && "editedAt" in answer.card
    ? (answer.card.editedAt ?? "")
    : null;

const titleOf = (answer: BoardCardAnswer | null): string | null =>
  answer !== null && "card" in answer && "title" in answer.card ? answer.card.title : null;

const isLocked = (answer: BoardCardAnswer | null) =>
  answer !== null && "card" in answer && isLockedCard(answer.card);

/** The edit named for a part that could not be drawn: none is it, so it is asked for again. */
const notDrawn = "";

const loadingCard: BoardCard<never> = { status: "loading" };
const notShown: BoardCardBody<never> = { kind: "note", text: "Preview not available" };
const loadingBody: BoardCardBody<never> = { kind: "loading" };

/** What a card draws of a part that is not a slide. */
export const plainBodyOf = (part: Exclude<BoardCardPart, { kind: "slide" }>) => {
  if (part.kind === "cells") return { kind: "cells", rows: part.rows } as const;
  if (part.kind === "chart") return { kind: "chart", chart: part.chart } as const;
  const text = part.kind === "empty" ? "Nothing here yet" : "Open to see it";
  return { kind: "note", text } as const;
};

const hasFailedParts = ({ drawn }: Entry<unknown>) =>
  [...drawn.values()].some(({ editedAt }) => editedAt === notDrawn);

const noNames: BoardCardNames = { personOf: () => undefined, conversationOf: () => undefined };

export class BoardCards<Picture = BoardCardPicture> {
  readonly #options: BoardCardsOptions<Picture>;
  readonly #now: () => number;
  readonly #entries = new Map<string, Entry<Picture>>();
  readonly #listeners = new Set<() => void>();
  #shown: ReadonlyArray<WhiteboardCardTarget> = [];
  /** The parts wanted of each card near the screen, by its key. */
  #near: ReadonlyMap<string, ReadonlyMap<string, Part>> = new Map();
  /** The docs the list held last; `null` until it was read. */
  #listed: ReadonlyMap<string, ListedDoc> | null = null;
  /** How often anything at all may have changed, as after being offline. */
  #catchUps = 0;
  #heldLosses = 0;
  #names = noNames;
  #namesVersion = 0;
  #isVisible = true;
  #isClosed = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #partsTimer: ReturnType<typeof setTimeout> | undefined;
  #restsFrom: number | null = null;
  #tick: ReturnType<typeof setInterval> | undefined;
  /** What is being asked now, each after the one before. */
  #asking: Promise<unknown> = Promise.resolve();
  #reading: Promise<unknown> = Promise.resolve();
  #isPumping = false;
  #isPumpingParts = false;

  constructor(options: BoardCardsOptions<Picture>) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#tick = setInterval(() => this.#onTick(), 30_000);
  }

  /** The page closed: nothing more is asked for, and nothing is kept. */
  close(): void {
    this.#isClosed = true;
    clearTimeout(this.#timer);
    clearTimeout(this.#partsTimer);
    clearInterval(this.#tick);
    this.#entries.clear();
    this.#shown = [];
    this.#near = new Map();
    this.#listeners.clear();
    void this.#options.zeke.leaveBoardCards(this.#options.viewId).catch(() => undefined);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #tell() {
    for (const listener of this.#listeners) listener();
  }

  /** "Edited 2 hours ago" goes on being true. */
  #onTick() {
    if (this.#isVisible && this.#near.size > 0) this.#tell();
  }

  // What a card shows.

  readonly get = (target: WhiteboardCardTarget): BoardCard<Picture> => {
    const entry = this.#entries.get(keyOf(sourceOf(target)));
    if (entry === undefined || entry.answer === null) return loadingCard;
    const now = this.#now();
    const at = `${this.#namesVersion} ${Math.floor(now / 30_000)}`;
    const known = entry.words.get(target);
    if (known?.at === at) return known.card;
    const { answer, changedAt } = entry;
    const body = entry.drawn.get(partKeyOf(partOf(target)))?.body ?? loadingBody;
    const card = boardCardOf(answer, body, this.#names, {
      now,
      changedAt,
      ago: this.#options.ago,
    });
    entry.words.set(target, { at, card });
    return card;
  };

  /**
   * How often a card held for an export lost what it showed. An export that
   * finds more after drawing may have drawn what is no longer the person's.
   */
  get heldLosses(): number {
    return this.#heldLosses;
  }

  /** Whether a card shows all it should: a slide or a sheet's cells too, as of its last edit. */
  isWhole(target: WhiteboardCardTarget): boolean {
    const { status } = this.get(target);
    if (status !== "ready") return status === "locked";
    const entry = this.#entries.get(keyOf(sourceOf(target)));
    const part = partOf(target);
    return (
      entry !== undefined &&
      this.#missingParts(entry, new Map([[partKeyOf(part), part]])).length === 0
    );
  }

  /** The answer a card's message came with, for opening it in its thread. */
  parentMessageOf(target: WhiteboardCardTarget): string | null {
    const answer = this.#entries.get(keyOf(sourceOf(target)))?.answer ?? null;
    return answer !== null && "card" in answer && "parentMessageId" in answer.card
      ? answer.card.parentMessageId
      : null;
  }

  setNames(names: BoardCardNames): void {
    if (names === this.#names) return;
    this.#names = names;
    this.#namesVersion += 1;
    this.#tell();
  }

  readonly choices = (target: WhiteboardCardTarget): BoardCardChoices | null => {
    const contents = this.#entries.get(keyOf(sourceOf(target)))?.contents ?? null;
    if (contents?.kind === "slides" && target.kind === "slides") {
      const { docId, slideId } = target;
      return {
        name: "Slide",
        chosen: Math.max(
          0,
          contents.slides.findIndex(({ id }) => id === slideId),
        ),
        choices: contents.slides.map(({ id, title }, index) => ({
          label: `${index + 1}. ${title}`,
          target: { kind: "slides", docId, slideId: id },
        })),
      };
    }
    if (contents?.kind !== "sheets" || target.kind !== "sheets") return null;
    const { docId, sheetId, chartId, range } = target;
    const { sheets, charts } = contents;
    const chart = charts.findIndex(({ id }) => id === chartId);
    const sheet = Math.max(
      0,
      sheets.findIndex(({ id }) => id === sheetId),
    );
    return {
      name: "Show",
      chosen: chart === -1 ? sheet : sheets.length + chart,
      choices: [
        ...sheets.map(({ id, name }) => ({
          label: name,
          target: { kind: "sheets" as const, docId, sheetId: id },
        })),
        ...charts.map(({ id, title }) => ({
          label: `Chart: ${title}`,
          target: { kind: "sheets" as const, docId, chartId: id },
        })),
      ],
      ...(range === undefined ? {} : { range }),
      withRange: (typed) => {
        const read = parseA1Range(typed);
        const of = sheets[sheet];
        return read === null || of === undefined
          ? null
          : { kind: "sheets", docId, sheetId: of.id, range: read.canonical };
      },
    };
  };

  // What is asked for, and when.

  readonly show = (targets: ReadonlyArray<WhiteboardCardTarget>): void => {
    // Told at each drawing, mostly the same.
    if (
      targets.length === this.#shown.length &&
      targets.every((target, index) => target === this.#shown[index])
    ) {
      return;
    }
    this.#shown = targets;
    const near = new Map<string, Map<string, Part>>();
    for (const target of targets) {
      const key = keyOf(sourceOf(target));
      let parts = near.get(key);
      if (parts === undefined) {
        if (near.size >= maxNear) continue;
        parts = new Map();
        near.set(key, parts);
        this.#entryOf(sourceOf(target));
      }
      const part = partOf(target);
      if (hasParts(sourceOf(target))) parts.set(partKeyOf(part), part);
    }
    this.#near = near;
    this.#trim(near);
    this.#restsFrom ??= this.#now();
    const waited = this.#now() - this.#restsFrom;
    this.#wakeIn(Math.min(restMs, Math.max(0, longestRestMs - waited)));
  };

  setVisible(isVisible: boolean): void {
    this.#isVisible = isVisible;
    if (isVisible) this.#wakeIn(0);
  }

  /** The person came back to the window: what is not of the last seconds is asked for again. */
  refresh(): void {
    const old = this.#now() - freshEnoughMs;
    this.#ask((entry) => entry.answeredAt < old);
  }

  /** The app heard that messages of these channels may have changed, or anything at all. */
  messagesChanged({ channelIds }: { readonly channelIds: ReadonlyArray<string> | null }): void {
    if (channelIds === null) {
      this.#catchUps += 1;
      // One dropped may start over, at the end of the entries.
      for (const entry of Array.from(this.#entries.values())) {
        if (entry.source.kind === "message" && !this.#isAskedAnew(entry)) this.#drop(entry);
        else if (hasFailedParts(entry)) entry.readsAgainAt = 0;
      }
      this.#tell();
    }
    this.#ask(
      ({ source }) =>
        channelIds === null || (source.kind === "message" && channelIds.includes(source.channelId)),
    );
  }

  /**
   * The workspace's docs as the server lists them now: a card renamed or
   * edited since, or listed anew, is asked for; one no longer listed is
   * let go of (see the top of this file).
   */
  docsChanged(docs: ReadonlyMap<string, ListedDoc>): void {
    const before = this.#listed;
    this.#listed = docs;
    let hasDropped = false;
    // One dropped may start over, at the end of the entries.
    for (const entry of Array.from(this.#entries.values())) {
      const { source, answer } = entry;
      if (source.kind === "message" || docs.has(source.docId)) continue;
      const wasListed = before?.has(source.docId) === true;
      if (!wasListed && (isLocked(answer) || this.#isAskedAnew(entry))) continue;
      this.#drop(entry);
      hasDropped = true;
    }
    if (hasDropped) this.#tell();
    this.#ask(({ source, answer }) => {
      if (source.kind === "message" || answer === null) return false;
      const listed = docs.get(source.docId);
      const edit = editOf(answer);
      if (edit === null || listed === undefined) return (edit === null) !== (listed === undefined);
      return listed.title !== titleOf(answer) || Date.parse(listed.editedAt) > Date.parse(edit);
    });
  }

  /**
   * Whether a change is answered by asking again while the old answer shows.
   * Not so for an export, which draws what it holds and asks for nothing anew.
   */
  #isAskedAnew({ key }: Entry<Picture>): boolean {
    return this.#near.has(key) && !this.#held.has(key);
  }

  #isWanted({ key }: Entry<Picture>): boolean {
    return this.#near.has(key) || this.#held.has(key);
  }

  /**
   * Lets go of all of `entry`: what is on its way for it lands on nothing
   * shown. One still wanted starts over, as if it was never answered.
   */
  #drop(entry: Entry<Picture>) {
    if (this.#held.has(entry.key)) this.#heldLosses += 1;
    this.#entries.delete(entry.key);
    if (this.#isWanted(entry)) this.#entryOf(entry.source);
  }

  #ask(isWanted: (entry: Entry<Picture>) => boolean) {
    const now = this.#now();
    for (const entry of this.#entries.values()) if (isWanted(entry)) entry.dueAt = now;
    this.#wakeIn(0);
  }

  #entryOf(source: BoardCardSource): Entry<Picture> {
    const key = keyOf(source);
    const known = this.#entries.get(key);
    // Used last: a Map keeps its order, so the first is the one longest unused.
    if (known !== undefined) {
      this.#entries.delete(key);
      this.#entries.set(key, known);
      return known;
    }
    const entry: Entry<Picture> = {
      key,
      source,
      answer: null,
      dueAt: 0,
      answeredAt: 0,
      failures: 0,
      changedAt: null,
      contents: null,
      drawn: new Map(),
      readsAgainAt: 0,
      words: new WeakMap(),
    };
    this.#entries.set(key, entry);
    return entry;
  }

  #trim(near: ReadonlyMap<string, unknown>) {
    let extra = this.#entries.size - near.size - maxKept;
    let drawn = [...this.#entries.values()].filter(
      ({ key, drawn: parts }) => parts.size > 0 && !near.has(key),
    ).length;
    for (const [key, entry] of this.#entries) {
      if (extra <= 0 && drawn <= maxKeptDrawn) return;
      if (near.has(key) || this.#held.has(key)) continue;
      if (entry.drawn.size > 0 && drawn > maxKeptDrawn) {
        entry.drawn.clear();
        entry.words = new WeakMap();
        drawn -= 1;
      }
      if (extra > 0) {
        this.#entries.delete(key);
        extra -= 1;
      }
    }
  }

  #wakeIn(ms: number) {
    if (this.#isClosed) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#restsFrom = null;
      void this.#pump();
      void this.#pumpParts();
    }, ms);
  }

  /** Asks for the cards near the screen that are due, then sleeps until the next is. */
  async #pump() {
    if (this.#isPumping) return;
    this.#isPumping = true;
    try {
      while (!this.#isClosed && this.#isVisible) {
        const now = this.#now();
        const entries = [...this.#near.keys()].flatMap((key) => this.#entries.get(key) ?? []);
        const due = entries.filter(({ dueAt }) => dueAt <= now).slice(0, cardsPerRequest);
        if (due.length === 0) {
          const next = Math.min(...entries.map(({ dueAt }) => dueAt));
          if (Number.isFinite(next)) this.#wakeIn(Math.max(1_000, next - now));
          return;
        }
        await this.#load(due);
        void this.#pumpParts();
      }
    } finally {
      this.#isPumping = false;
    }
  }

  #load(entries: ReadonlyArray<Entry<Picture>>): Promise<void> {
    const { zeke, accountId, workspaceId } = this.#options;
    const load = this.#asking.then(async () => {
      if (this.#isClosed) return;
      const dueBefore = entries.map(({ dueAt }) => dueAt);
      const listedBefore = this.#listed;
      const answers = await zeke
        .loadBoardCards({ accountId, workspaceId, sources: entries.map(({ source }) => source) })
        .catch((): ReadonlyArray<BoardCardAnswer> => []);
      if (this.#isClosed) return;
      entries.forEach((entry, index) => {
        const answer = answers[index] ?? { status: "failed" };
        // Heard to change while it was asked for: asked once more.
        const isHeardSince = entry.dueAt !== dueBefore[index];
        // Main keeps back an answer that something changed under. An export has to know of it.
        const isKeptBack = isHeardSince && answer.status === "failed" && !this.#held.has(entry.key);
        if (!isKeptBack) this.#settle(entry, answer, isHeardSince);
        // Read before a list that lacks it: the list may be the later word.
        if (this.#listed !== listedBefore && this.#isShownUnlisted(entry))
          entry.dueAt = this.#now();
      });
      this.#tell();
    });
    this.#asking = load;
    return load;
  }

  #isShownUnlisted({ source, answer }: Entry<Picture>): boolean {
    return (
      source.kind !== "message" &&
      editOf(answer) !== null &&
      this.#listed !== null &&
      !this.#listed.has(source.docId)
    );
  }

  #settle(entry: Entry<Picture>, answer: BoardCardAnswer, isHeardSince: boolean) {
    const now = this.#now();
    const [before, after] = [editOf(entry.answer), editOf(answer)];
    if (before !== null && after !== null && Date.parse(after) > (Date.parse(before) || 0)) {
      entry.changedAt = now;
    }
    if (before !== null && after === null && this.#held.has(entry.key)) this.#heldLosses += 1;
    const isAnswered = answer.status === "current";
    entry.failures = isAnswered ? 0 : entry.failures + 1;
    entry.dueAt = isHeardSince
      ? entry.dueAt
      : now +
        (isAnswered ? refreshMs : Math.min(refreshMs, firstRetryMs * 2 ** (entry.failures - 1)));
    entry.answeredAt = now;
    entry.answer = answer;
    if (after === null) this.#forgetParts(entry);
    entry.words = new WeakMap();
  }

  #forgetParts(entry: Entry<Picture>) {
    entry.drawn.clear();
    entry.contents = null;
    entry.changedAt = null;
    entry.readsAgainAt = 0;
  }

  // Decks and workbooks.

  /** The parts of `entry` wanted that were never drawn, or drawn before its last edit. */
  #missingParts(entry: Entry<Picture>, wanted: ReadonlyMap<string, Part>): ReadonlyArray<Part> {
    const edit = editOf(entry.answer);
    if (edit === null || !hasParts(entry.source)) return [];
    return [...wanted]
      .filter(([key]) => entry.drawn.get(key)?.editedAt !== edit)
      .map(([, part]) => part);
  }

  async #pumpParts() {
    if (this.#isPumpingParts) return;
    this.#isPumpingParts = true;
    try {
      while (!this.#isClosed && this.#isVisible) {
        const now = this.#now();
        let next = Number.POSITIVE_INFINITY;
        let found: { readonly entry: Entry<Picture>; readonly parts: ReadonlyArray<Part> } | null =
          null;
        for (const [key, wanted] of this.#near) {
          const entry = this.#entries.get(key);
          const parts = entry === undefined ? [] : this.#missingParts(entry, wanted);
          if (entry === undefined || parts.length === 0) continue;
          const isNew = parts.some((part) => !entry.drawn.has(partKeyOf(part)));
          const readsAt = isNew ? 0 : entry.readsAgainAt;
          if (readsAt <= now) {
            found = { entry, parts };
            break;
          }
          next = Math.min(next, readsAt);
        }
        if (found === null) {
          clearTimeout(this.#partsTimer);
          if (Number.isFinite(next)) {
            this.#partsTimer = setTimeout(() => void this.#pumpParts(), next - now);
          }
          return;
        }
        await this.#read(found.entry, found.parts.slice(0, boardCardMaxParts));
      }
    } finally {
      this.#isPumpingParts = false;
    }
  }

  #read(entry: Entry<Picture>, parts: ReadonlyArray<Part>): Promise<void> {
    const read = this.#reading.then(async () => {
      const edit = editOf(entry.answer);
      if (this.#isClosed || edit === null) return;
      const catchUps = this.#catchUps;
      const answer = await this.#askParts(entry.source, parts);
      const bodies = await Promise.all(
        parts.map((_, index) => this.#bodyOf(entry.source, answer, index)),
      );
      // The person may have lost it meanwhile, or the page closed.
      if (this.#isClosed || editOf(entry.answer) === null) return;
      if (answer.status === "locked") {
        if (this.#held.has(entry.key)) this.#heldLosses += 1;
        entry.answer = { status: "current", card: { _tag: "WhiteboardCardLocked" } };
        this.#forgetParts(entry);
      } else {
        parts.forEach((part, index) => {
          const key = partKeyOf(part);
          const known = entry.drawn.get(key);
          const body = bodies[index];
          // One that could not be drawn keeps what it showed, and is tried again.
          entry.drawn.set(
            key,
            body === null || body === undefined
              ? { part, body: known?.body ?? notShown, editedAt: notDrawn }
              : { part, body, editedAt: edit },
          );
        });
        const isWhole = bodies.every((body) => body !== null);
        // One that failed while the server came back is tried again now, not in a minute.
        const waits = isWhole ? readAgainMs : catchUps === this.#catchUps ? refreshMs : 0;
        entry.readsAgainAt = this.#now() + waits;
        if (answer.status === "done") entry.contents = answer.contents;
      }
      entry.words = new WeakMap();
      this.#tell();
    });
    this.#reading = read;
    return read;
  }

  #askParts(source: BoardCardSource, parts: ReadonlyArray<Part>): Promise<BoardCardPartsAnswer> {
    const { zeke, accountId, workspaceId } = this.#options;
    if (source.kind !== "slides" && source.kind !== "sheets") {
      return Promise.resolve({ status: "failed" });
    }
    const { kind, docId } = source;
    const of = { accountId, workspaceId, viewId: this.#options.viewId, docId, parts };
    return zeke
      .loadBoardCardParts(kind === "slides" ? { ...of, kind } : { ...of, kind })
      .catch(() => ({ status: "failed" }) as const);
  }

  /** What the card draws of the part at `index`; `null` when there is nothing to draw it from. */
  async #bodyOf(
    source: BoardCardSource,
    answer: BoardCardPartsAnswer,
    index: number,
  ): Promise<BoardCardBody<Picture> | null> {
    const part = answer.status === "done" ? answer.parts[index] : undefined;
    if (part === undefined || source.kind === "message") return null;
    if (part.kind !== "slide") return plainBodyOf(part);
    return this.#options.drawSlide(source.docId, part).then(
      (picture) => ({ kind: "picture", picture }) as const,
      () => null,
    );
  }

  // An export.

  /** Cards an export waits for, on the screen or not. */
  #held: ReadonlySet<string> = new Set();

  /**
   * Asks for all of `targets` now, on the screen or not, and what they
   * draw. Each is shown as the server says at this moment; `onProgress`
   * hears the share done.
   */
  async loadAll(
    targets: ReadonlyArray<WhiteboardCardTarget>,
    {
      signal,
      onProgress,
    }: { readonly signal: AbortSignal; readonly onProgress: (share: number) => void },
  ): Promise<void> {
    const wanted = new Map<string, Map<string, Part>>();
    for (const target of targets) {
      const { key } = this.#entryOf(sourceOf(target));
      const parts = wanted.get(key) ?? new Map<string, Part>();
      parts.set(partKeyOf(partOf(target)), partOf(target));
      wanted.set(key, parts);
    }
    this.#held = new Set(wanted.keys());
    const entries = () => [...wanted.keys()].flatMap((key) => this.#entries.get(key) ?? []);
    try {
      const all = entries();
      let done = 0;
      const count =
        Math.ceil(all.length / cardsPerRequest) + all.filter((e) => hasParts(e.source)).length;
      const step = () => onProgress((done += 1) / count);
      for (let from = 0; from < all.length; from += cardsPerRequest) {
        signal.throwIfAborted();
        await this.#load(all.slice(from, from + cardsPerRequest));
        step();
      }
      // Let go of while they were asked for: once more, for what the server says now.
      const dropped = entries().filter(({ answer }) => answer === null);
      for (let from = 0; from < dropped.length; from += cardsPerRequest) {
        signal.throwIfAborted();
        await this.#load(dropped.slice(from, from + cardsPerRequest));
      }
      for (const entry of entries().filter(({ source }) => hasParts(source))) {
        const missing = this.#missingParts(entry, wanted.get(entry.key)!);
        for (let from = 0; from < missing.length; from += boardCardMaxParts) {
          signal.throwIfAborted();
          await this.#read(entry, missing.slice(from, from + boardCardMaxParts));
        }
        step();
      }
      signal.throwIfAborted();
    } catch (error) {
      this.releaseAll();
      throw error;
    }
  }

  /** The export is drawn: the cards off the screen are let go of as any other. */
  releaseAll(): void {
    this.#held = new Set();
    this.#trim(this.#near);
  }
}

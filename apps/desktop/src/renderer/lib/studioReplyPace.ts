import { type StudioComing, studioReplyParts } from "./studioReplyBlocks.ts";

/**
 * When a reply that is still being written shows more of itself: a finished
 * block at once, and the finished sentences of a long one when the agent
 * pauses or nothing new has come for a while. Never less than was shown. The
 * live line under it follows what is being written, slowly enough to read.
 */

/** Two changes of the text are at least this far apart. */
const gapMs = 400;
/** The agent has paused when nothing came for this long. */
const pauseMs = 800;
/** Nothing new showed for this long, though the agent goes on writing. */
const longWaitMs = 2_000;
/** A live line stays at least this long. */
const lineMs = 1_000;
/** With nothing finished for this long, the live line says that it takes a while. */
const slowMs = 10_000;

export interface StudioReplyPace {
  /** How much of the text shows, and since when. */
  readonly shown: number;
  readonly shownAt: number;
  /** How much was written, and when it last grew. */
  readonly length: number;
  readonly grewAt: number;
  /** How much was finished, shown or not, and since when. */
  readonly finished: number;
  readonly finishedAt: number;
  readonly line: {
    readonly coming: StudioComing | "slow";
    /** How much was finished when it came. */
    readonly finished: number;
    /** Goes up by one with every line. */
    readonly turn: number;
    readonly at: number;
  };
}

/** The pace of a reply that comes on screen with `text`: all that is finished shows. */
export const startStudioReplyPace = (text: string, now: number): StudioReplyPace => {
  const { blocksEnd: finished, sentencesEnd, coming } = studioReplyParts(text);
  return {
    shown: sentencesEnd,
    shownAt: now,
    length: text.length,
    grewAt: now,
    finished,
    finishedAt: now,
    line: { coming, finished, turn: 0, at: now },
  };
};

/** What shows now, and when to look again if nothing comes. */
export const paceStudioReply = (
  before: StudioReplyPace,
  text: string,
  now: number,
): { readonly pace: StudioReplyPace; readonly lookAgainAt: number } => {
  const { blocksEnd, sentencesEnd, coming } = studioReplyParts(text);
  const grewAt = text.length === before.length ? before.grewAt : now;
  const finishedAt = blocksEnd === before.finished ? before.finishedAt : now;
  let { shown, shownAt, line } = before;
  const waits: Array<number> = [];

  if (blocksEnd > shown) {
    if (now >= shownAt + gapMs) {
      shown = blocksEnd;
      shownAt = now;
    } else {
      waits.push(shownAt + gapMs);
    }
  }
  const showSentences = (end: number, at: number) => {
    const due = Math.max(shownAt + gapMs, at);
    if (blocksEnd > shown || end <= shown) return;
    if (now >= due) {
      shown = end;
      shownAt = now;
    } else {
      waits.push(due);
    }
  };
  showSentences(sentencesEnd, shownAt + longWaitMs);
  showSentences(studioReplyParts(text, true).sentencesEnd, grewAt + pauseMs);

  const isSlow = now >= finishedAt + slowMs;
  const next = isSlow ? "slow" : coming;
  if (!isSlow) {
    waits.push(finishedAt + slowMs);
  }
  if (next !== line.coming || blocksEnd !== line.finished) {
    if (now >= line.at + lineMs) {
      line = { coming: next, finished: blocksEnd, turn: line.turn + 1, at: now };
    } else {
      waits.push(line.at + lineMs);
    }
  }

  return {
    pace: { shown, shownAt, length: text.length, grewAt, finished: blocksEnd, finishedAt, line },
    lookAgainAt: Math.min(...waits),
  };
};

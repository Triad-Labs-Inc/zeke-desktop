import { canonicalStudioActivityId } from "@zeke/shared/studioState";
import type { AdapterRunEmitter } from "../HarnessAdapter.ts";

/**
 * Keeps assistant prose in separate paragraphs across tool boundaries.
 *
 * Providers stream text, call tools, then stream more text with no separator,
 * so "Let me check.Found it" would run together. Studio also splits a turn's
 * text into bursts at each activity's `contentOffset`; a `\n\n` at the boundary
 * lets those slices end on a paragraph instead of mid-sentence.
 */

type NewlineCount = 0 | 1 | 2;

const clampNewlineCount = (count: number): NewlineCount => (count >= 2 ? 2 : count === 1 ? 1 : 0);

const leadingNewlineCount = (text: string): NewlineCount => {
  if (text.startsWith("\n\n")) {
    return 2;
  }
  if (text.startsWith("\n")) {
    return 1;
  }
  return 0;
};

const nextTrailingNewlineCount = (previous: NewlineCount, text: string): NewlineCount => {
  if (text.endsWith("\n\n")) {
    return 2;
  }
  if (text === "\n") {
    return clampNewlineCount(previous + 1);
  }
  if (text.endsWith("\n")) {
    return 1;
  }
  return 0;
};

export interface ParagraphBreakTracker {
  /** Emits `text`, preceded by just enough newlines to start a paragraph after a boundary. */
  readonly emitText: (text: string) => boolean;
  /** Marks a tool or turn boundary: the next text starts a new paragraph. */
  readonly markBoundary: () => void;
}

export const makeParagraphBreakTracker = (
  emitTextDelta: (delta: string) => void,
): ParagraphBreakTracker => {
  let emittedText = false;
  let lastTrailingNewlines: NewlineCount = 0;
  let needsParagraphBreak = false;

  return {
    emitText: (text) => {
      if (text.length === 0) {
        return false;
      }
      let separatorLen: NewlineCount = 0;
      if (needsParagraphBreak && emittedText) {
        const existingBreaks = Math.min(2, lastTrailingNewlines + leadingNewlineCount(text));
        if (existingBreaks === 0) {
          separatorLen = 2;
          emitTextDelta("\n\n");
        } else if (existingBreaks === 1) {
          separatorLen = 1;
          emitTextDelta("\n");
        }
      }
      needsParagraphBreak = false;
      emittedText = true;
      const beforeText = clampNewlineCount(lastTrailingNewlines + separatorLen);
      lastTrailingNewlines = nextTrailingNewlineCount(beforeText, text);
      emitTextDelta(text);
      return true;
    },
    markBoundary: () => {
      if (emittedText) {
        needsParagraphBreak = true;
      }
    },
  };
};

/**
 * Wraps an adapter emitter so prose that resumes after a new activity starts a
 * new paragraph. Only the first event of each activity id (heartbeats folded
 * into their parent) is a boundary: updates to a step already shown never
 * split text.
 */
export const withParagraphBreaks = (emitter: AdapterRunEmitter): AdapterRunEmitter => {
  const tracker = makeParagraphBreakTracker(emitter.emitTextDelta);
  const seenActivityIds = new Set<string>();
  return {
    ...emitter,
    emitTextDelta: (delta) => {
      tracker.emitText(delta);
    },
    emitActivity: (item, call) => {
      const id = canonicalStudioActivityId(item.id);
      if (!seenActivityIds.has(id)) {
        seenActivityIds.add(id);
        tracker.markBoundary();
      }
      emitter.emitActivity(item, call);
    },
  };
};

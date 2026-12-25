import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { studioStore, useStudioStore } from "./studioStore.ts";
import type { StudioStoreSlice } from "./studioStoreTypes.ts";
import { stepBackToStudioThread, stepIntoStudioThread } from "./studioThreadOpen.ts";
import { studioThreadForestOf } from "./studioThreadTree.ts";

/**
 * The threads visited in Studio, for the title bar's Back and Forward. The
 * window's own history has one stop for all of Studio
 * (`navigationHistory.ts`), so these come before its stops, while a thread is
 * on screen. Kept in memory, for one workspace at a time.
 */

interface Trail {
  /** Oldest first; no thread follows itself. */
  readonly stops: ReadonlyArray<string>;
  /** The thread on screen, or the last one that was. */
  readonly at: number;
}

const maxStops = 50;
const noTrail: Trail = { stops: [], at: -1 };

const trail = createStore<Trail>(() => noTrail);

const threadOnScreen = (s: StudioStoreSlice): string | null =>
  s.activeView === "chats" ? s.selectedChatId : null;

// Followed here, not where a thread is opened, so a thread opened from anywhere counts.
studioStore.subscribe((state, before) => {
  if (state.scopeGeneration !== before.scopeGeneration) {
    trail.setState(noTrail, true);
  }
  const chatId = threadOnScreen(state);
  const { stops, at } = trail.getState();
  if (chatId === null || stops[at] === chatId) return;
  const next = [...stops.slice(0, at + 1), chatId].slice(-maxStops);
  trail.setState({ stops: next, at: next.length - 1 }, true);
});

/** The nearest stop that way that is another thread still in the list. */
const stopFrom = (s: StudioStoreSlice, { stops, at }: Trail, step: 1 | -1): number | null => {
  const here = threadOnScreen(s);
  if (here === null) return null;
  const { byId } = studioThreadForestOf(s);
  for (let index = at + step; index >= 0 && index < stops.length; index += step) {
    const chatId = stops[index];
    if (chatId !== undefined && chatId !== here && byId.has(chatId)) return index;
  }
  return null;
};

const go = (step: 1 | -1): void => {
  const current = trail.getState();
  const index = stopFrom(studioStore.getState(), current, step);
  const chatId = index === null ? undefined : current.stops[index];
  if (index === null || chatId === undefined) return;
  // First, so that arriving there is no new visit.
  trail.setState({ ...current, at: index }, true);
  if (step === -1) stepBackToStudioThread(chatId);
  else stepIntoStudioThread(chatId);
};

const goBack = () => go(-1);
const goForward = () => go(1);

/** Back and Forward among Studio's threads; `null` where there is none that way. */
export const useStudioTrail = (): {
  readonly back: (() => void) | null;
  readonly forward: (() => void) | null;
} => {
  const current = useStore(trail);
  // Under Settings, Back leaves Settings, as it does everywhere.
  const canGoBack = useStudioStore((s) => s.visible && stopFrom(s, current, -1) !== null);
  const canGoForward = useStudioStore((s) => s.visible && stopFrom(s, current, 1) !== null);
  return { back: canGoBack ? goBack : null, forward: canGoForward ? goForward : null };
};

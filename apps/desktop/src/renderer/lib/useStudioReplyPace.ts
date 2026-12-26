import { useLayoutEffect, useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { studioLiveLine } from "./studioLiveLine.ts";
import { paceStudioReply, startStudioReplyPace, type StudioReplyPace } from "./studioReplyPace.ts";

/** `stopped`: the agent waits, as for an approval, and can go on writing. */
export type StudioProseState = "writing" | "stopped" | "done";

/** Kept while the window is open, so what the person saw is there when they come back. */
const paces = createStore<
  Readonly<Record<string, StudioReplyPace & { readonly isStopped?: true }>>
>(() => ({}));

/**
 * One stretch of an agent's words, `proseId`, as it shows while it is written:
 * all that is finished at first, also of what came while the person was
 * elsewhere, then more as it is finished (`paceStudioReply`). Whole at a stop
 * and at its end, at once. `line` is what the live line says, or `null` when
 * nothing is on its way.
 */
export function useStudioReplyPace(
  proseId: string,
  text: string,
  state: StudioProseState,
): { readonly text: string; readonly line: string | null } {
  const isWriting = state === "writing";
  const [first] = useState(() =>
    isWriting ? startStudioReplyPace(text, performance.now()) : null,
  );
  const shown = useStore(paces, (all) => all[proseId]?.shown ?? 0);
  const line = useStore(paces, (all) => all[proseId]?.line) ?? first?.line;

  useLayoutEffect(() => {
    if (state === "done") {
      return undefined;
    }
    if (state === "stopped") {
      const pace = startStudioReplyPace(text, performance.now());
      paces.setState({ [proseId]: { ...pace, shown: text.length, isStopped: true } });
      return undefined;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      const now = performance.now();
      const kept = paces.getState()[proseId];
      // After a stop the waits start again, and what showed stays.
      const goesOn = kept !== undefined && kept.isStopped !== true;
      const before = goesOn ? kept : startStudioReplyPace(text, now);
      const least = Math.max(before.shown, kept?.shown ?? 0, first?.shown ?? 0);
      const { pace, lookAgainAt } = paceStudioReply({ ...before, shown: least }, text, now);
      paces.setState({ [proseId]: pace });
      if (Number.isFinite(lookAgainAt)) {
        timer = setTimeout(look, Math.max(0, lookAgainAt - now));
      }
    };
    look();
    return () => clearTimeout(timer);
  }, [proseId, text, state, first]);

  if (!isWriting) {
    return { text, line: null };
  }
  return {
    text: text.slice(0, Math.max(shown, first?.shown ?? 0)),
    line: line === undefined ? null : studioLiveLine(proseId, line.turn, line.coming),
  };
}

export const resetStudioReplyPaceForTests = (): void => paces.setState({}, true);

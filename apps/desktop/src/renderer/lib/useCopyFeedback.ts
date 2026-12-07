import { useEffect, useState } from "react";
import { copyToClipboard } from "./clipboard.ts";

/** How long a copy button says "Copied" before returning to its label. */
export const copiedFeedbackFor = 2_000;

export type CopyFeedbackResult = "copied" | "failed" | null;

interface CopyFeedbackState {
  readonly result: CopyFeedbackResult;
  readonly count: number;
}

/**
 * Shared copy-to-clipboard state for buttons that briefly show "Copied"
 * and stay quiet (or announce an error) on failure. Each successful copy
 * restarts the timer; a failure stays visible until the next attempt.
 */
export function useCopyFeedback(
  failureLog: string,
  options?: { readonly reportFailure?: boolean },
) {
  const reportFailure = options?.reportFailure === true;
  const [state, setState] = useState<CopyFeedbackState>({ result: null, count: 0 });
  useEffect(() => {
    if (state.result !== "copied") {
      return undefined;
    }
    const timer = setTimeout(
      () =>
        setState((current) =>
          current.count === state.count ? { ...current, result: null } : current,
        ),
      copiedFeedbackFor,
    );
    return () => clearTimeout(timer);
  }, [state.result, state.count]);

  /** Shows how `write` (which says whether it copied, never rejecting) ended. */
  const copyWith = (write: () => Promise<boolean>) =>
    write().then((done) => {
      if (!done && !reportFailure) {
        return;
      }
      setState((current) => ({
        result: done ? "copied" : "failed",
        count: current.count + 1,
      }));
    });

  const copy = (text: string) => copyWith(() => copyToClipboard(text, failureLog));

  return { result: state.result, copy, copyWith };
}

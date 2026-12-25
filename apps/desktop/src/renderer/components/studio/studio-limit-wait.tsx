import type { StudioRun } from "@zeke/shared";
import { useRef } from "react";
import { studioProviderLimitErrorCode } from "@zeke/shared/studioState";
import { usePressInPlace } from "../../lib/pressInPlace.ts";
import { isStudioRunLimited } from "../../lib/studioRunWaits.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { Button } from "../ui/button.tsx";

/** Whether the AI account's usage limit cut a run off. Studio goes on with it in the next one. */
export const isStudioRunCutOff = (run: StudioRun | undefined): boolean =>
  run?.status === "interrupted" && run.errorCode === studioProviderLimitErrorCode;

/** Beside "Waiting for Claude": the thread goes on by itself, but need not wait to be asked. */
export function StudioTryLimitNow({ run }: { readonly run: StudioRun }) {
  const isLimited = useStudioStore((s) => isStudioRunLimited(s, run));
  return isLimited ? <TryNowButton run={run} /> : null;
}

function TryNowButton({ run }: { readonly run: StudioRun }) {
  // It comes in by itself, where the person may be about to press something else.
  const place = useRef<HTMLSpanElement>(null);
  usePressInPlace(place);
  const busy = useStudioStore((s) => s.busyAction);
  const actions = useStudioStore((s) => s.actions);
  return (
    <span ref={place} className="flex shrink-0">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        aria-label="Try now instead of waiting"
        onClick={() => {
          void actions.tryHeldRunNow(run.runId);
        }}
      >
        Try now
      </Button>
    </span>
  );
}

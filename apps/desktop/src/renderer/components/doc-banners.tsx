import { useState } from "react";
import { docCapabilitiesOf, type RescueWhy, rescueWhyOf } from "../lib/docCapabilities.ts";
import {
  type DocSessionSnapshot,
  type DocSessionStore,
  shallowEqual,
  useDocSessionValue,
} from "../lib/useDocSession.ts";
import { Button } from "./ui/button.tsx";

/**
 * What the open doc says above its text, at most one thing at a time:
 *
 * - `rescue`: edits written here can't reach the doc any more (access
 *   ended, it was deleted, or the person may only view now), and are kept
 *   on this computer to save as a new Private doc or discard.
 * - `gone`: the doc is gone for the person, with nothing to rescue: the
 *   page shows only that (`DocGone`).
 * - `unsupported`: a newer format, read-only here.
 * - `problem`: what main said (too large, signed out).
 * - `error`: the doc could not open.
 */
export type DocNotice =
  | { readonly kind: "rescue"; readonly why: RescueWhy }
  | { readonly kind: "gone"; readonly status: "access-ended" | "deleted" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "problem"; readonly text: string }
  | { readonly kind: "error"; readonly text: string }
  | null;

export function docNoticeOf(snapshot: DocSessionSnapshot): DocNotice {
  if (snapshot.error !== null) {
    return { kind: "error", text: snapshot.error };
  }
  const state = snapshot.state;
  if (state === null) {
    return null;
  }
  const why = rescueWhyOf(state);
  if (why !== null) {
    return { kind: "rescue", why };
  }
  const gone = docCapabilitiesOf(state, undefined).gone;
  if (gone !== null) {
    return { kind: "gone", status: gone };
  }
  if (state.unsupportedFormat) {
    return { kind: "unsupported" };
  }
  return state.problem === null ? null : { kind: "problem", text: state.problem };
}

const rescueWords: Readonly<Record<RescueWhy, string>> = {
  "access-ended": "You no longer have access to this doc.",
  deleted: "This doc was deleted.",
  "read-only": "You can only view this doc now.",
};

const unsupportedWords =
  "This doc uses a newer format than this version of Zeke knows. You can read it; update Zeke to edit it.";

/**
 * The banner over the doc's text, in the 680 column: calm, plain words,
 * and for a rescue its two buttons (disabled while one runs). It renders
 * only when the notice changes, never for typing or the unsent count.
 */
export function DocBanners({
  store,
  onSaveCopy,
  onDiscard,
}: {
  store: DocSessionStore;
  onSaveCopy: () => Promise<boolean>;
  onDiscard: () => Promise<boolean>;
}) {
  const notice = useDocSessionValue(store, docNoticeOf, shallowEqual);
  const [pending, setPending] = useState(false);
  if (notice === null || notice.kind === "gone") {
    return null;
  }
  const run = (action: () => Promise<boolean>) => {
    setPending(true);
    void action().finally(() => setPending(false));
  };
  if (notice.kind === "rescue") {
    return (
      <div
        role="alert"
        className="mb-6 flex flex-col gap-3 rounded-md border border-border bg-muted/50 px-4 py-3 text-[13px]/5"
      >
        <p>
          {rescueWords[notice.why]} The edits you wrote while offline couldn't be saved to it. They
          are kept on this computer.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button disabled={pending} onClick={() => run(onSaveCopy)}>
            Save as a new private doc
          </Button>
          <Button variant="outline" disabled={pending} onClick={() => run(onDiscard)}>
            Discard
          </Button>
        </div>
      </div>
    );
  }
  return (
    <p
      role={notice.kind === "error" ? "alert" : "status"}
      className="mb-6 rounded-md border border-border bg-muted/50 px-4 py-3 text-[13px]/5"
    >
      {notice.kind === "unsupported" ? unsupportedWords : notice.text}
    </p>
  );
}

/** The whole page for a doc gone with nothing to rescue. */
export function DocGone({ status }: { status: "access-ended" | "deleted" }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-16 text-center">
      <h1 className="font-display text-lg/6 font-bold text-foreground">
        {status === "deleted" ? "This doc was deleted" : "You no longer have access to this doc"}
      </h1>
      <p className="max-w-sm text-sm/5 text-muted-foreground">
        Pick another doc in the sidebar, or start a new one.
      </p>
    </div>
  );
}

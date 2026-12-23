import type { DocKind } from "@zeke/shared/docRules";
import { useState, useSyncExternalStore } from "react";
import type { RescueWhy } from "../lib/docCapabilities.ts";
import {
  type DocSessionSnapshot,
  type DocSessionStore,
  useDocSessionValue,
} from "../lib/useDocSession.ts";
import { docBannerWords, docNoticeOf, sizeWarningDismissals } from "./doc-banners.tsx";
import { Button } from "./ui/button.tsx";

/**
 * The bars under a deck's or whiteboard's header, each across the editor
 * with a line under it, never a boxed card (boards C20a, C21):
 *
 * - `rescue`: edits that can't reach the document, kept on this computer to
 *   save as a new private one or discard, above the dimmed tools.
 * - `size-near`: the one warning, at 80% of the size limit, with a meter
 *   and advice; dismissed for the rest of this app's session.
 * - `size-reached`: the document is full.
 */
export type DocumentBarState =
  | { readonly kind: "rescue"; readonly why: RescueWhy }
  | { readonly kind: "size-near" }
  | { readonly kind: "size-reached" }
  | null;

export const documentBarOf = (snapshot: DocSessionSnapshot): DocumentBarState => {
  const notice = docNoticeOf(snapshot);
  return notice?.kind === "rescue" ||
    notice?.kind === "size-near" ||
    notice?.kind === "size-reached"
    ? notice
    : null;
};

/** The size bars' sentences, each kind's own. */
export interface DocumentBarWords {
  readonly sizeNear: string;
  readonly sizeNearAdvice: string;
  readonly sizeReached: string;
  readonly sizeReachedStill: string;
}

const rescueKept =
  "The edits you made while offline couldn't be saved to it. They are kept on this computer.";

export function DocumentBar({
  store,
  kind,
  bar,
  words,
  onSaveCopy,
  onDiscard,
}: {
  store: DocSessionStore;
  kind: DocKind;
  bar: DocumentBarState;
  words: DocumentBarWords;
  onSaveCopy: () => Promise<boolean>;
  onDiscard: () => Promise<boolean>;
}) {
  const docId = useDocSessionValue(store, (snapshot) => snapshot.state?.docId ?? null);
  const dismissed = useSyncExternalStore(
    sizeWarningDismissals.subscribe,
    () => docId !== null && sizeWarningDismissals.has(docId),
  );
  const [pending, setPending] = useState(false);
  const common = docBannerWords(kind);
  if (bar === null) return null;
  if (bar.kind === "rescue") {
    const run = (action: () => Promise<boolean>) => {
      setPending(true);
      void action().finally(() => setPending(false));
    };
    return (
      <div
        role="alert"
        className="flex shrink-0 items-center justify-between gap-4 border-b border-border bg-sidebar px-4 py-3"
      >
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className="text-sm/5 font-semibold text-foreground">{common.rescue[bar.why]}</p>
          <p className="text-[13px]/[19px] text-foreground/85">{rescueKept}</p>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button disabled={pending} onClick={() => run(onSaveCopy)}>
            {common.saveCopy}
          </Button>
          <Button variant="outline" disabled={pending} onClick={() => run(onDiscard)}>
            Discard
          </Button>
        </div>
      </div>
    );
  }
  if (bar.kind === "size-reached") {
    return (
      <div
        role="alert"
        className="flex shrink-0 flex-col gap-0.5 border-b border-border bg-sidebar px-4 py-3"
      >
        <p className="text-sm/5 font-semibold text-foreground">{words.sizeReached}</p>
        <p className="text-[13px]/[19px] text-foreground/85">{words.sizeReachedStill}</p>
      </div>
    );
  }
  if (docId === null || dismissed) return null;
  return (
    <div
      role="status"
      className="flex shrink-0 items-center justify-between gap-4 border-b border-border bg-thread-tint px-4 py-2.5"
    >
      <div className="flex min-w-0 items-center gap-3">
        <span
          aria-hidden="true"
          data-testid="deck-size-meter"
          className="flex h-1.5 w-[120px] shrink-0 rounded-full bg-foreground/10"
        >
          <span className="h-1.5 w-4/5 rounded-full bg-clay" />
        </span>
        <p className="min-w-0 text-[13px]/[19px] text-foreground/85">
          <span className="font-semibold text-foreground">{words.sizeNear}</span>{" "}
          {words.sizeNearAdvice}
        </p>
      </div>
      <Button
        variant="ghost"
        size="md"
        onClick={() => sizeWarningDismissals.dismiss(docId)}
        className="shrink-0 text-[13px] font-medium text-muted-foreground"
      >
        Dismiss
      </Button>
    </div>
  );
}

import { useState, useSyncExternalStore } from "react";
import type { RescueWhy } from "../lib/docCapabilities.ts";
import { savedCopyNotices } from "../lib/savedCopyNotices.ts";
import {
  type DocSessionSnapshot,
  type DocSessionStore,
  shallowEqual,
  useDocSessionValue,
} from "../lib/useDocSession.ts";
import { docBannerWords, docNoticeOf, sizeWarningDismissals } from "./doc-banners.tsx";
import { Button } from "./ui/button.tsx";

/**
 * A Space deck's own bars under its header, each across the editor with
 * a line under it, never a boxed card (boards C20a, C21):
 *
 * - `rescue`: edits that can't reach the deck, kept on this computer to
 *   save as a new private deck or discard, above the dimmed toolbar.
 * - `size-near`: the one warning, at 80% of the size limit, with a meter
 *   and advice; dismissed for the rest of this app's session.
 * - `size-reached`: the deck is full; the toolbar dims and the slide takes
 *   no edits, while reading, presenting and export keep working.
 *
 * The rest of a document's banners (a problem, a newer format) are the
 * document's own (`DocBanners`).
 */
export type DeckBar =
  | { readonly kind: "rescue"; readonly why: RescueWhy }
  | { readonly kind: "size-near" }
  | { readonly kind: "size-reached" }
  | null;

export const deckBarOf = (snapshot: DocSessionSnapshot): DeckBar => {
  const notice = docNoticeOf(snapshot);
  return notice?.kind === "rescue" ||
    notice?.kind === "size-near" ||
    notice?.kind === "size-reached"
    ? notice
    : null;
};

/** Whether the toolbar dims (C20a, C21b): edits kept to rescue, or the deck at its size limit. */
export const deckToolbarDimmedOf = (snapshot: DocSessionSnapshot): boolean => {
  const bar = deckBarOf(snapshot);
  return bar?.kind === "rescue" || bar?.kind === "size-reached";
};

const slidesWords = docBannerWords("slides");

/** The deck bars' sentences (C20a, C21). */
export const deckBarWords = {
  ...slidesWords.rescue,
  rescueKept:
    "The edits you made while offline couldn't be saved to it. They are kept on this computer.",
  saveCopy: slidesWords.saveCopy,
  sizeNear: "This deck is nearly at its size limit.",
  sizeNearAdvice: "Smaller pictures, or moving some slides to a new deck, will make room.",
  sizeReached: slidesWords.sizeReached,
  sizeReachedStill: "You can still read, present and export it.",
} as const;

export function DeckBars({
  store,
  onSaveCopy,
  onDiscard,
}: {
  store: DocSessionStore;
  onSaveCopy: () => Promise<boolean>;
  onDiscard: () => Promise<boolean>;
}) {
  const bar = useDocSessionValue(store, deckBarOf, shallowEqual);
  const docId = useDocSessionValue(store, (snapshot) => snapshot.state?.docId ?? null);
  const dismissed = useSyncExternalStore(
    sizeWarningDismissals.subscribe,
    () => docId !== null && sizeWarningDismissals.has(docId),
  );
  const [pending, setPending] = useState(false);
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
          <p className="text-sm/5 font-semibold text-foreground">{deckBarWords[bar.why]}</p>
          <p className="text-[13px]/[19px] text-foreground/85">{deckBarWords.rescueKept}</p>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button disabled={pending} onClick={() => run(onSaveCopy)}>
            {deckBarWords.saveCopy}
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
        <p className="text-sm/5 font-semibold text-foreground">{deckBarWords.sizeReached}</p>
        <p className="text-[13px]/[19px] text-foreground/85">{deckBarWords.sizeReachedStill}</p>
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
          <span className="font-semibold text-foreground">{deckBarWords.sizeNear}</span>{" "}
          {deckBarWords.sizeNearAdvice}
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

/**
 * A rescue copy just saved without some of its pictures (they were not on
 * this computer): one quiet line on the copy, until dismissed.
 */
export function SavedCopyNotice({ docId }: { docId: string }) {
  const notice = useSyncExternalStore(savedCopyNotices.subscribe, () => savedCopyNotices.of(docId));
  if (notice === null) return null;
  return (
    <div
      role="status"
      className="flex shrink-0 items-center justify-between gap-4 border-b border-border bg-thread-tint px-4 py-2.5"
    >
      <p className="min-w-0 text-[13px]/[19px] text-foreground/85">{notice}</p>
      <Button
        variant="ghost"
        size="md"
        onClick={() => savedCopyNotices.dismiss(docId)}
        className="shrink-0 text-[13px] font-medium text-muted-foreground"
      >
        Dismiss
      </Button>
    </div>
  );
}

/**
 * Access removed with nothing to keep (C20b), or the deck deleted: the
 * editor gives way to a plain page.
 */
export function DeckGone({ status }: { status: "access-ended" | "deleted" }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-16 text-center">
      <h1 className="font-display text-lg/6 font-bold text-foreground">
        {slidesWords.goneTitle[status]}
      </h1>
      <p className="max-w-sm text-sm/5 text-muted-foreground">
        Pick another document in the sidebar, or start a new one.
      </p>
    </div>
  );
}

import { useSyncExternalStore } from "react";
import { savedCopyNotices } from "../lib/savedCopyNotices.ts";
import {
  type DocSessionSnapshot,
  type DocSessionStore,
  shallowEqual,
  useDocSessionValue,
} from "../lib/useDocSession.ts";
import { docBannerWords } from "./doc-banners.tsx";
import { DocumentBar, documentBarOf, type DocumentBarWords } from "./document-bars.tsx";
import { Button } from "./ui/button.tsx";

/**
 * A Space deck's own bars under its header (boards C20a, C21), in
 * `DocumentBar`'s form: its rescue, its one size warning, and its end,
 * after which reading, presenting and export keep working.
 *
 * The rest of a document's banners (a problem, a newer format) are the
 * document's own (`DocBanners`).
 */
export const deckBarOf = documentBarOf;

/** Whether the toolbar dims (C20a, C21b): edits kept to rescue, or the deck at its size limit. */
export const deckToolbarDimmedOf = (snapshot: DocSessionSnapshot): boolean => {
  const bar = deckBarOf(snapshot);
  return bar?.kind === "rescue" || bar?.kind === "size-reached";
};

const slidesWords = docBannerWords("slides");

/** The deck bars' sentences (C20a, C21). */
export const deckBarWords: DocumentBarWords = {
  sizeNear: "This deck is nearly at its size limit.",
  sizeNearAdvice: "Smaller pictures, or moving some slides to a new deck, will make room.",
  sizeReached: slidesWords.sizeReached,
  sizeReachedStill: "You can still read, present and export it.",
};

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
  return (
    <DocumentBar
      store={store}
      kind="slides"
      bar={bar}
      words={deckBarWords}
      onSaveCopy={onSaveCopy}
      onDiscard={onDiscard}
    />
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

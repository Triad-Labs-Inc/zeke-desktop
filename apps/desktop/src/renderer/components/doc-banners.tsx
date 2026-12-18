import { docSyncNoticesOf } from "@zeke/doc-sync";
import { type DocKind, docKindNounOf } from "@zeke/shared/docRules";
import { useState, useSyncExternalStore } from "react";
import type { DocSessionState } from "../../docsIpc.ts";
import { docCapabilitiesOf, isEnded, type RescueWhy, rescueWhyOf } from "../lib/docCapabilities.ts";
import {
  type DocSessionSnapshot,
  type DocSessionStore,
  shallowEqual,
  useDocSessionValue,
} from "../lib/useDocSession.ts";
import { Button } from "./ui/button.tsx";

/**
 * What the open document says above its body, at most one thing at a
 * time, in the words of its kind ("doc", "deck", "sheet"):
 *
 * - `rescue`: edits written here can't reach the document any more
 *   (access ended, it was deleted, the person may only view now, or a
 *   workbook's offline edits do not fit its size limit), and are kept on
 *   this computer to save as a new private one or discard. A workbook
 *   whose role went down while online has nothing to rescue: its session
 *   dropped those edits (`DocRefusedEdits`).
 * - `gone`: the document is gone for the person, with nothing to rescue:
 *   the page shows only that (`DocGone`).
 * - `unsupported`: a newer format, read-only here.
 * - `size-reached`: an edit could not be saved for the document's size.
 * - `problem`: what main said (signed out, an edit too large at once).
 * - `offline`: the connection is down, or coming back, after the room's
 *   copy arrived; only where the page asks for it (`offline`), as the
 *   prose page says it in its bar instead.
 * - `size-near`: the document passed 80% of its size limit; the person
 *   may dismiss it for the rest of this app's session.
 * - `error`: the document could not open.
 */
export type DocNotice =
  | { readonly kind: "rescue"; readonly why: RescueWhy }
  | { readonly kind: "gone"; readonly status: "access-ended" | "deleted" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "size-reached" }
  | { readonly kind: "problem"; readonly text: string }
  | { readonly kind: "offline" }
  | { readonly kind: "size-near" }
  | { readonly kind: "error"; readonly text: string }
  | null;

export function docNoticeOf(
  snapshot: DocSessionSnapshot,
  options: { readonly offline?: boolean } = {},
): DocNotice {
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
  if (isEnded(state)) {
    return null;
  }
  if (state.sizeLimit === "reached") {
    return { kind: "size-reached" };
  }
  if (state.problem !== null) {
    return { kind: "problem", text: state.problem };
  }
  if (options.offline === true && isOfflineAfterSync(state)) {
    return { kind: "offline" };
  }
  return state.sizeLimit === "near" ? { kind: "size-near" } : null;
}

/**
 * Down, or reconnecting, once the room's copy had arrived: one state for
 * both, so a connection retrying does not flicker between two banners.
 */
const isOfflineAfterSync = (state: DocSessionState) =>
  state.status === "offline" || (state.status === "connecting" && state.synced);

/** The banners' sentences for a document of `kind`; the sync's own come from `docSyncNoticesOf`. */
export const docBannerWords = (kind: DocKind) => {
  const noun = docKindNounOf(kind);
  const sync = docSyncNoticesOf(kind);
  return {
    rescue: {
      "access-ended": `You no longer have access to this ${noun}.`,
      deleted: `This ${noun} was deleted.`,
      "read-only": sync.viewOnly,
      "too-large": sync.limitReached,
    } satisfies Readonly<Record<RescueWhy, string>>,
    rescueKept:
      "The edits you wrote while offline couldn't be saved to it. They are kept on this computer.",
    saveCopy: `Save as a new private ${noun}`,
    unsupported: `This ${noun} uses a newer format than this version of Zeke knows. You can read it; update Zeke to edit it.`,
    sizeReached: sync.tooLarge,
    sizeNear: `This ${noun} is close to its size limit. Once it is full, new edits can't be saved.`,
    offline: `You're offline. Edits to this ${noun} are kept on this computer and sync when Zeke reconnects.`,
    goneTitle: {
      deleted: `This ${noun} was deleted`,
      "access-ended": `You no longer have access to this ${noun}`,
    },
    goneHint: "Pick another document in the sidebar, or start a new one.",
  } as const;
};

/** A workbook's own banner words (boards C20a, C21 and D25), beside `docBannerWords("sheets")`. */
export const sheetBannerWords = {
  rescueKept:
    "The edits you made while offline couldn't be saved to it. They are kept on this computer.",
  sizeNearChip: "Nearly full",
  sizeNear: "This sheet is nearly at its size limit.",
  sizeNearAdvice: "Deleting sheets you no longer need, or old imported data, will make room.",
  sizeReachedAfter: "You can still read and export it.",
} as const;

/**
 * The documents whose size warning was dismissed, for the rest of this
 * app's session: a small store, so every banner of a document hears it.
 */
export const sizeWarningDismissals = (() => {
  let dismissed: ReadonlySet<string> = new Set();
  const listeners = new Set<() => void>();
  const publish = (next: ReadonlySet<string>) => {
    dismissed = next;
    for (const listener of listeners) {
      listener();
    }
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    has: (docId: string) => dismissed.has(docId),
    dismiss: (docId: string) => {
      if (!dismissed.has(docId)) {
        publish(new Set([...dismissed, docId]));
      }
    },
    /** Forgets every dismissal (a new app session; tests). */
    reset: () => {
      if (dismissed.size > 0) {
        publish(new Set());
      }
    },
  };
})();

/** What a plain banner says, by its notice's kind. */
const plainText = (
  words: ReturnType<typeof docBannerWords>,
): Readonly<Record<"unsupported" | "size-reached" | "offline", string>> => ({
  unsupported: words.unsupported,
  "size-reached": words.sizeReached,
  offline: words.offline,
});

/**
 * The banner over the document's body: calm, plain words, and for a
 * rescue its two buttons (disabled while one runs). It renders only when
 * the notice changes, never for typing or the unsent count.
 */
export function DocBanners({
  store,
  docKind = "doc",
  offline = false,
  onSaveCopy,
  onDiscard,
}: {
  store: DocSessionStore;
  /** The document's kind, whose word the banners use. */
  docKind?: DocKind;
  /** Whether to say so while offline (a page with no sync word in its bar). */
  offline?: boolean;
  onSaveCopy: () => Promise<boolean>;
  onDiscard: () => Promise<boolean>;
}) {
  const notice = useDocSessionValue(
    store,
    (snapshot) => docNoticeOf(snapshot, { offline }),
    shallowEqual,
  );
  const docId = useDocSessionValue(store, (snapshot) => snapshot.state?.docId ?? null);
  const [pending, setPending] = useState(false);
  const dismissed = useSyncExternalStore(
    sizeWarningDismissals.subscribe,
    () => docId !== null && sizeWarningDismissals.has(docId),
  );
  if (notice === null || notice.kind === "gone") {
    return null;
  }
  const words = docBannerWords(docKind);
  const run = (action: () => Promise<boolean>) => {
    setPending(true);
    void action().finally(() => setPending(false));
  };
  if (docKind === "sheets") {
    return (
      <SheetBanner
        notice={notice}
        words={words}
        pending={pending}
        sizeWarningShown={docId !== null && !dismissed}
        onSaveCopy={() => run(onSaveCopy)}
        onDiscard={() => run(onDiscard)}
        onDismissSizeWarning={() => {
          if (docId !== null) sizeWarningDismissals.dismiss(docId);
        }}
      />
    );
  }
  if (notice.kind === "rescue") {
    return (
      <div
        role="alert"
        className="mb-6 flex flex-col gap-3 rounded-md border border-border bg-muted/50 px-4 py-3 text-[13px]/5"
      >
        <p>
          {words.rescue[notice.why]} {words.rescueKept}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button disabled={pending} onClick={() => run(onSaveCopy)}>
            {words.saveCopy}
          </Button>
          <Button variant="outline" disabled={pending} onClick={() => run(onDiscard)}>
            Discard
          </Button>
        </div>
      </div>
    );
  }
  if (notice.kind === "size-near") {
    if (docId === null || dismissed) {
      return null;
    }
    return (
      <div
        role="status"
        className="mb-6 flex items-center gap-3 rounded-md border border-border bg-muted/50 px-4 py-3 text-[13px]/5"
      >
        <p className="min-w-0 flex-1">{words.sizeNear}</p>
        <Button variant="outline" onClick={() => sizeWarningDismissals.dismiss(docId)}>
          Dismiss
        </Button>
      </div>
    );
  }
  const text =
    notice.kind === "problem" || notice.kind === "error"
      ? notice.text
      : plainText(words)[notice.kind];
  return (
    <p
      role={notice.kind === "error" || notice.kind === "size-reached" ? "alert" : "status"}
      className="mb-6 rounded-md border border-border bg-muted/50 px-4 py-3 text-[13px]/5"
    >
      {text}
    </p>
  );
}

/**
 * A workbook's banner: a full-width bar under its header, over its toolbar
 * (boards C20a, C21 and D25), where a prose doc's sits in its column.
 */
function SheetBanner({
  notice,
  words,
  pending,
  sizeWarningShown,
  onSaveCopy,
  onDiscard,
  onDismissSizeWarning,
}: {
  notice: Exclude<DocNotice, null | { readonly kind: "gone" }>;
  words: ReturnType<typeof docBannerWords>;
  pending: boolean;
  sizeWarningShown: boolean;
  onSaveCopy: () => void;
  onDiscard: () => void;
  onDismissSizeWarning: () => void;
}) {
  if (notice.kind === "rescue") {
    return (
      <div
        role="alert"
        className="flex shrink-0 flex-wrap items-center gap-x-6 gap-y-2 border-b border-border bg-background px-4 py-3"
      >
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="text-sm/5 font-semibold text-foreground">{words.rescue[notice.why]}</p>
          <p className="text-[13px]/5 text-foreground/80">{sheetBannerWords.rescueKept}</p>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button disabled={pending} onClick={onSaveCopy}>
            {words.saveCopy}
          </Button>
          <Button variant="outline" disabled={pending} onClick={onDiscard}>
            Discard
          </Button>
        </div>
      </div>
    );
  }
  if (notice.kind === "size-near") {
    if (!sizeWarningShown) {
      return null;
    }
    return (
      <div
        role="status"
        className="flex h-11 shrink-0 items-center gap-3 border-b border-border bg-thread-tint px-4 text-[13px]/5"
      >
        <span className="shrink-0 rounded-full bg-mention-chip px-2 py-0.5 text-xs/4 font-semibold text-mention">
          {sheetBannerWords.sizeNearChip}
        </span>
        <p className="min-w-0 flex-1 truncate text-foreground/80">
          <span className="font-semibold text-foreground">{sheetBannerWords.sizeNear}</span>{" "}
          {sheetBannerWords.sizeNearAdvice}
        </p>
        <button
          type="button"
          onClick={onDismissSizeWarning}
          className="shrink-0 rounded-sm text-[13px]/5 font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          Dismiss
        </button>
      </div>
    );
  }
  if (notice.kind === "size-reached") {
    return (
      <div
        role="alert"
        className="flex shrink-0 flex-col justify-center gap-0.5 border-b border-border bg-thread-tint px-4 py-2.5 text-[13px]/5"
      >
        <p className="font-semibold text-foreground">{words.sizeReached}</p>
        <p className="text-foreground/80">{sheetBannerWords.sizeReachedAfter}</p>
      </div>
    );
  }
  const text =
    notice.kind === "problem" || notice.kind === "error"
      ? notice.text
      : plainText(words)[notice.kind];
  return (
    <p
      role={notice.kind === "error" ? "alert" : "status"}
      className="shrink-0 border-b border-border px-4 py-2.5 text-[13px]/5 text-foreground"
    >
      {text}
    </p>
  );
}

/** The whole page for a document gone with nothing to rescue. */
export function DocGone({
  status,
  docKind = "doc",
}: {
  status: "access-ended" | "deleted";
  docKind?: DocKind;
}) {
  const words = docBannerWords(docKind);
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-16 text-center">
      <h1 className="font-display text-lg/6 font-bold text-foreground">
        {words.goneTitle[status]}
      </h1>
      <p className="max-w-sm text-sm/5 text-muted-foreground">{words.goneHint}</p>
    </div>
  );
}

import { type DocKind, type DocKindNoun, docKindNounOf } from "@zeke/shared/docRules";
import { useState } from "react";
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
 *   (access ended, it was deleted, or the person may only view now), and
 *   are kept on this computer to save as a new private one or discard. A
 *   workbook never offers it for `read-only`: the room's refusal drops
 *   its edits (`dropsRefusedEdits`), and the grid turns to the role's line.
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
  docKind: DocKind = "doc",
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
  if (why !== null && !(docKind === "sheets" && why === "read-only")) {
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
  // A workbook's refused edits are on their way out: the role's line says the rest.
  if (state.problem !== null && !(docKind === "sheets" && state.unsentConflict !== null)) {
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

const rescueWords = (noun: DocKindNoun): Readonly<Record<RescueWhy, string>> => ({
  "access-ended": `You no longer have access to this ${noun}.`,
  deleted: `This ${noun} was deleted.`,
  "read-only": `You can only view this ${noun} now.`,
});

/** The banners' sentences for a document of `kind`. */
export const docBannerWords = (kind: DocKind) => {
  const noun = docKindNounOf(kind);
  return {
    rescue: rescueWords(noun),
    rescueKept:
      "The edits you wrote while offline couldn't be saved to it. They are kept on this computer.",
    saveCopy: `Save as a new private ${noun}`,
    unsupported: `This ${noun} uses a newer format than this version of Zeke knows. You can read it; update Zeke to edit it.`,
    sizeReached: `This ${noun} has reached its size limit. New edits can't be saved.`,
    sizeNear: `This ${noun} is close to its size limit. Once it is full, new edits can't be saved.`,
    offline: `You're offline. Edits to this ${noun} are kept on this computer and sync when Zeke reconnects.`,
    goneTitle: {
      deleted: `This ${noun} was deleted`,
      "access-ended": `You no longer have access to this ${noun}`,
    },
    goneHint: `Pick another ${noun} in the sidebar, or start a new one.`,
  } as const;
};

/** The documents whose size warning was dismissed, for the rest of this app's session. */
const sizeWarningDismissed = new Set<string>();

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
    (snapshot) => docNoticeOf(snapshot, docKind, { offline }),
    shallowEqual,
  );
  const docId = useDocSessionValue(store, (snapshot) => snapshot.state?.docId ?? null);
  const [pending, setPending] = useState(false);
  const [, setDismissals] = useState(0);
  if (notice === null || notice.kind === "gone") {
    return null;
  }
  const words = docBannerWords(docKind);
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
    if (docId === null || sizeWarningDismissed.has(docId)) {
      return null;
    }
    return (
      <div
        role="status"
        className="mb-6 flex items-center gap-3 rounded-md border border-border bg-muted/50 px-4 py-3 text-[13px]/5"
      >
        <p className="min-w-0 flex-1">{words.sizeNear}</p>
        <Button
          variant="outline"
          onClick={() => {
            sizeWarningDismissed.add(docId);
            setDismissals((count) => count + 1);
          }}
        >
          Dismiss
        </Button>
      </div>
    );
  }
  const text =
    notice.kind === "unsupported"
      ? words.unsupported
      : notice.kind === "size-reached"
        ? words.sizeReached
        : notice.kind === "offline"
          ? words.offline
          : notice.text;
  return (
    <p
      role={notice.kind === "error" || notice.kind === "size-reached" ? "alert" : "status"}
      className="mb-6 rounded-md border border-border bg-muted/50 px-4 py-3 text-[13px]/5"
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

import { type DocKind, docKindNounOf, docTitleMaxLength } from "@zeke/shared/docRules";
import { LockIcon } from "lucide-react";
import { type KeyboardEvent, useRef, useState } from "react";
import type { DocEncoded } from "../../docsIpc.ts";
import { docCapabilitiesOf } from "../lib/docCapabilities.ts";
import { docTitleOf, spaceIdOf } from "../lib/docsSidebar.ts";
import { relativeTime } from "../lib/relativeTime.ts";
import type { DocsController } from "../lib/useDocs.ts";
import {
  type DocSessionSnapshot,
  type DocSessionStore,
  shallowEqual,
  useDocSessionValue,
} from "../lib/useDocSession.ts";
import { useNow } from "../lib/useNow.ts";
import { docNoticeOf } from "./doc-banners.tsx";
import { KindTile, SpaceIcon } from "./doc-kind-mark.tsx";
import { syncWordOf } from "./doc-save-word.tsx";
import type { DocumentFrameState } from "./document-frame.tsx";
import { Button } from "./ui/button.tsx";

/**
 * What the headers of a deck and a whiteboard share (B7, C19): the name to
 * rename with its status line, the save word, and the page that stands in
 * for a document that could not open.
 */

const normalTitle = (title: string) => title.replace(/\s+/g, " ").trim();

/**
 * The start of an editor's header: the kind tile, the document's name and
 * under it its status line (B7, C19).
 * Who may rename it clicks the name: Enter or leaving the box saves it,
 * only when changed, Escape puts it back. A saved name shows until the list has it, or the save fails.
 */
export function DocumentTitle({
  frame,
  docs,
  docId,
  edited,
}: {
  frame: DocumentFrameState;
  docs: DocsController;
  docId: string;
  /** Whether the line says when it was last edited (the editor's, B7). */
  edited: boolean;
}) {
  const doc = frame.doc;
  const canRename = useDocSessionValue(
    frame.store,
    (snapshot) => docCapabilitiesOf(snapshot.state, doc?.role).titleEditable,
  );
  const saved = frame.title;
  const [draft, setDraft] = useState<string | null>(null);
  // The name on its way, and the listed name it replaces.
  const [pending, setPending] = useState<{ readonly title: string; readonly from: string } | null>(
    null,
  );
  // Once the list has it, or says anything new, the list is the truth.
  if (pending !== null && (saved === pending.title || saved !== pending.from)) {
    setPending(null);
  }
  const shown = pending?.title ?? saved;
  // Escape: leaving the box puts the name back instead of saving it.
  const cancel = useRef(false);
  const commit = (value: string) => {
    setDraft(null);
    const next = normalTitle(value);
    if (next === normalTitle(shown) || next === "") {
      return;
    }
    setPending({ title: next, from: saved });
    void docs.renameDoc(docId, next).then((error) => {
      if (error !== null) {
        setPending((current) => (current?.title === next ? null : current));
      }
    });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    // Both leave the box: its blur is the one place a name is saved.
    if (event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.blur();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancel.current = true;
      event.currentTarget.blur();
    }
  };
  const onBlur = (value: string) => {
    const cancelled = cancel.current;
    cancel.current = false;
    if (cancelled) {
      setDraft(null);
    } else {
      commit(value);
    }
  };
  const name = docTitleOf(shown);
  const noun = docKindNounOf(frame.kind);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2.5">
      <KindTile kind={frame.kind} size="header" />
      <div className="flex min-w-0 flex-1 flex-col">
        {draft !== null && canRename ? (
          <input
            aria-label={`${noun.charAt(0).toUpperCase()}${noun.slice(1)} name`}
            autoFocus
            value={draft}
            maxLength={docTitleMaxLength}
            spellCheck={false}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={(event) => onBlur(event.currentTarget.value)}
            onKeyDown={onKeyDown}
            className="-mx-1 rounded-[4px] bg-transparent px-1 text-[15px]/5 font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        ) : (
          <h1 className="flex min-w-0 text-[15px]/5 font-semibold text-foreground">
            {canRename ? (
              <button
                type="button"
                title="Rename"
                onClick={() => setDraft(shown === "" ? "" : name)}
                className="-mx-1 min-w-0 truncate rounded-[4px] px-1 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
              >
                {name}
              </button>
            ) : (
              <span className="truncate">{name}</span>
            )}
          </h1>
        )}
        <DocumentStatusLine
          store={frame.store}
          doc={edited ? doc : undefined}
          spaceName={frame.space?.name ?? null}
          isPrivate={isOutsideSpaces(doc)}
        />
      </div>
    </div>
  );
}

/** Whether the list has the document outside any Space: a deck's or board's owner's alone (A7). */
export const isOutsideSpaces = (doc: DocEncoded | undefined) =>
  doc !== undefined && spaceIdOf(doc) === null;

/**
 * A document's status line (B7, C19): its Space (or, private, "Private to
 * you", A7), then while offline (or
 * coming back) after the room's copy arrived, in clay, how many edits
 * wait on this computer; otherwise when it was last edited.
 */
function DocumentStatusLine({
  store,
  doc,
  spaceName,
  isPrivate,
}: {
  store: DocSessionStore;
  /** The doc whose last edit to say, if any. */
  doc: DocEncoded | undefined;
  spaceName: string | null;
  /** Outside any Space: said where a document in one says its Space. */
  isPrivate: boolean;
}) {
  const now = useNow(60_000);
  const waiting = useDocSessionValue(store, editsWaitingOf, shallowEqual);
  const noAccess = useDocSessionValue(
    store,
    (snapshot) => snapshot.state?.status === "access-ended",
  );
  const then = doc === undefined ? Number.NaN : Date.parse(doc.editedAt);
  // In the editor's line only (C20a); the plain page says only the Space (C20b).
  const edited =
    doc !== undefined && noAccess
      ? "No access"
      : Number.isNaN(then)
        ? null
        : `Edited ${relativeTime(then, now)}`;
  const offline =
    waiting === null
      ? null
      : waiting.reconnecting
        ? reconnectingLineOf(waiting.count)
        : offlineLineOf(waiting.count);
  const place = isPrivate ? "Private to you" : spaceName;
  const lead = [place, offline === null ? edited : null]
    .filter((part) => part !== null)
    .join(" · ");
  if (lead === "" && offline === null) return null;
  return (
    <p className="flex min-w-0 items-center gap-1.5 text-xs/4 text-muted-foreground">
      {isPrivate ? (
        <LockIcon aria-hidden="true" strokeWidth={2.2} className="size-[11px] shrink-0" />
      ) : spaceName === null ? null : (
        <SpaceIcon strokeWidth={2.2} className="size-[11px]" />
      )}
      <span className="truncate">
        {lead}
        {lead !== "" && offline !== null ? " · " : null}
        {offline === null ? null : (
          <span role="status" className="text-mention">
            {offline}
          </span>
        )}
      </span>
    </p>
  );
}

/**
 * How many edits wait here while offline, or coming back, once the room's
 * copy had arrived, else `null`.
 */
const editsWaitingOf = (
  snapshot: DocSessionSnapshot,
): { readonly count: number; readonly reconnecting: boolean } | null =>
  // Nothing the person must read first (a rescue, the limit, a problem).
  docNoticeOf(snapshot, { offline: true })?.kind === "offline"
    ? {
        count: snapshot.state?.unsentCount ?? 0,
        reconnecting: snapshot.state?.status === "connecting",
      }
    : null;

/** What the status line says offline, by how many edits wait on this computer (board C19). */
export const offlineLineOf = (unsentCount: number): string =>
  unsentCount === 0
    ? "Offline"
    : unsentCount === 1
      ? "Offline · 1 edit will save when you reconnect"
      : `Offline · ${unsentCount} edits will save when you reconnect`;

/** What the status line says while reconnecting, by how many edits wait to save (board C19b). */
const reconnectingLineOf = (unsentCount: number): string =>
  unsentCount === 0
    ? "Reconnecting…"
    : unsentCount === 1
      ? "Reconnecting… · 1 edit waiting to save"
      : `Reconnecting… · ${unsentCount} edits waiting to save`;

/**
 * The save word, silent once saved (B7, as Docs'): never "Offline" while
 * the status line says so with its count.
 */
export function DocumentSyncWord({ store }: { store: DocSessionStore }) {
  const word = useDocSessionValue(store, (snapshot) =>
    editsWaitingOf(snapshot) === null ? syncWordOf(snapshot.state) : null,
  );
  return (
    <p
      role="status"
      className="shrink-0 text-[13px]/5 whitespace-nowrap text-muted-foreground empty:hidden"
    >
      {word}
    </p>
  );
}

/**
 * Failed to load (C22b), in the words of its kind: why opening failed, or offline
 * with no copy here; Try again, and back to its Space.
 */
export function DocumentFailed({
  kind,
  error,
  spaceName,
  onTryAgain,
  onBackToSpace,
}: {
  kind: DocKind;
  error: string | null;
  spaceName: string | null;
  onTryAgain: () => void;
  onBackToSpace: (() => void) | null;
}) {
  return (
    <div
      role="alert"
      className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-16 text-center"
    >
      <h2 className="font-display text-lg/6 font-bold text-foreground">
        This {docKindNounOf(kind)} couldn't be opened
      </h2>
      <p className="max-w-md text-sm/5 text-muted-foreground">
        {error === null || error === ""
          ? "Zeke couldn't reach the server and there is no copy on this computer yet."
          : error}
      </p>
      <div className="flex gap-2 pt-2">
        <Button size="lg" onClick={onTryAgain} className="rounded-md font-semibold">
          Try again
        </Button>
        {onBackToSpace === null ? null : (
          <Button variant="outline" size="lg" onClick={onBackToSpace} className="rounded-md">
            {spaceName === null ? "Back to the Space" : `Back to ${spaceName}`}
          </Button>
        )}
      </div>
    </div>
  );
}

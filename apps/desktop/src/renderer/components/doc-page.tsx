import { DocEditor, type DocEditorHandle } from "@zeke/doc-editor";
import { docTitleMaxLength } from "@zeke/shared/docRules";
import { PlusIcon } from "lucide-react";
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { DocEncoded } from "../../docsIpc.ts";
import { docCapabilitiesOf, isEnded, rescueWhyOf } from "../lib/docCapabilities.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import { relativeTime } from "../lib/relativeTime.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { type DocSessionStore, useDocSession, useDocSessionValue } from "../lib/useDocSession.ts";
import { useNow } from "../lib/useNow.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { DocBanners, DocGone } from "./doc-banners.tsx";
import { DocPageBar } from "./doc-page-bar.tsx";
import type { DocShareSources } from "../lib/docShare.ts";
import { Button } from "./ui/button.tsx";

/**
 * An open doc, from the boards "A1 · Share…" and "A4 · Opened by someone
 * who can only view": the page bar (`DocPageBar`), then a 680 column 28
 * under it with the title (Manrope 34 on 42, bold, -0.01em), a quiet
 * "Edited …" line, and the body (`DocEditor`) bound to this window's copy
 * of the doc (`useDocSession`). The doc opens on mount and closes on
 * unmount; the caller keys this by account, workspace and doc.
 *
 * Typing renders nothing here: the editor writes to the `Y.Doc`, which
 * sends its own updates, and each part below reads only the value of the
 * session it shows.
 */
export function DocPage(props: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  notices: ReactNode;
  /** The people and channels the share menu offers. */
  shareSources: DocShareSources;
}) {
  // Each attempt is a page and a session of its own.
  const [attempt, setAttempt] = useState(0);
  const reopen = useCallback(() => setAttempt((current) => current + 1), []);
  return <OpenDocPage key={attempt} {...props} onReopen={reopen} />;
}

function OpenDocPage({
  entry,
  docs,
  docId,
  notices,
  shareSources,
  onReopen,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  notices: ReactNode;
  shareSources: DocShareSources;
  onReopen: () => void;
}) {
  const store = useDocSession(entry.accountId, entry.workspace.id, docId);
  const listed = docs.workspace?.docs.find((doc) => doc.id === docId);
  // The doc as last listed, for a doc that leaves the list (deleted, access ended).
  const [known, setKnown] = useState(listed);
  if (listed !== undefined && listed !== known) {
    setKnown(listed);
  }
  const doc = listed ?? known;
  const gone = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, undefined).gone,
  );
  // Ended with unsent edits too, while the page offers to save or discard
  // them (`gone` is `null` then).
  const ended = useDocSessionValue(
    store,
    (snapshot) => snapshot.error !== null || isEnded(snapshot.state),
  );
  const endedWithRescue = useDocSessionValue(
    store,
    (snapshot) => isEnded(snapshot.state) && rescueWhyOf(snapshot.state) !== null,
  );
  // Opening this doc again (its row, or the list showing it again after it
  // left) opens a new session only once this one ended: a live editor is
  // never rebuilt by a click on its own row. Nor is the save-or-discard
  // banner of a doc still missing from the list: a new session could only
  // end the same way.
  const [seenRequest, setSeenRequest] = useState(docs.openRequest);
  const [wasListed, setWasListed] = useState(listed !== undefined);
  const [reopening, setReopening] = useState(false);
  if (seenRequest !== docs.openRequest || wasListed !== (listed !== undefined)) {
    setSeenRequest(docs.openRequest);
    setWasListed(listed !== undefined);
    const relisted = !wasListed && listed !== undefined;
    const clicked = seenRequest !== docs.openRequest;
    const rescuing = endedWithRescue && listed === undefined;
    if (ended && (relisted || (clicked && !rescuing))) {
      setReopening(true);
    }
  }
  useEffect(() => {
    if (reopening) {
      onReopen();
    }
  }, [reopening, onReopen]);
  const editorRef = useRef<DocEditorHandle>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);

  const focusRequest =
    docs.titleFocus !== null && docs.titleFocus.docId === docId ? docs.titleFocus.request : null;
  useEffect(() => {
    if (focusRequest !== null) {
      titleRef.current?.focus();
    }
  }, [focusRequest]);

  const title = doc?.title ?? "";
  return (
    <main aria-label={docTitleOf(title)} className="flex min-w-0 flex-1 flex-col bg-background">
      <DocPageBar
        entry={entry}
        doc={doc}
        docs={docs}
        store={store}
        shareSources={shareSources}
        onRename={() => {
          titleRef.current?.focus();
          titleRef.current?.select();
        }}
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {notices === null ? null : <div className="px-6 pt-2">{notices}</div>}
        {gone !== null ? (
          <DocGone status={gone} />
        ) : (
          <div className="px-6 pt-7 pb-24">
            <article className="mx-auto flex w-full max-w-[680px] flex-col">
              <DocBanners
                store={store}
                onSaveCopy={() => docs.saveUnsentCopy(docId, title)}
                onDiscard={() => docs.discardUnsent(docId)}
              />
              <DocTitle
                docId={docId}
                doc={doc}
                docs={docs}
                store={store}
                titleRef={titleRef}
                editorRef={editorRef}
              />
              {doc === undefined ? (
                <div className="h-[26px]" />
              ) : (
                <EditedLine editedAt={doc.editedAt} />
              )}
              <DocBody store={store} editorRef={editorRef} />
            </article>
          </div>
        )}
      </div>
    </main>
  );
}

const titleClass =
  "w-full font-display text-[34px]/[42px] font-bold tracking-[-0.01em] text-foreground wrap-anywhere";

/** A title as it is saved: one line, single spaces, trimmed. */
const normalTitle = (title: string) => title.replace(/\s+/g, " ").trim();

/**
 * The doc's title: a text box for who may edit, saved on leaving it
 * ("Untitled" while empty), and only when the person changed it, so a
 * rename from someone else meanwhile is never written over. Enter leaves
 * it for the body's start; Escape puts the title back. A saved title shows
 * until the list has it, or the save fails.
 */
function DocTitle({
  docId,
  doc,
  docs,
  store,
  titleRef,
  editorRef,
}: {
  docId: string;
  doc: DocEncoded | undefined;
  docs: DocsController;
  store: DocSessionStore;
  titleRef: RefObject<HTMLTextAreaElement | null>;
  editorRef: RefObject<DocEditorHandle | null>;
}) {
  const editable = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, doc?.role).titleEditable,
  );
  const saved = doc?.title ?? "";
  const [draft, setDraft] = useState(saved);
  const [editing, setEditing] = useState(false);
  // The title on its way, and the listed title it replaces.
  const [pending, setPending] = useState<{ readonly title: string; readonly from: string } | null>(
    null,
  );
  // Once the list has it, or says anything new, the list is the truth.
  if (pending !== null && (saved === pending.title || saved !== pending.from)) {
    setPending(null);
  }
  const shown = pending?.title ?? saved;
  // The title as it was when editing started.
  const base = useRef(shown);
  // Escape: leaving the box puts the title back instead of saving it.
  const cancel = useRef(false);

  if (!editable) {
    return <h1 className={titleClass}>{docTitleOf(saved)}</h1>;
  }
  const commit = () => {
    const next = normalTitle(draft);
    if (next === normalTitle(base.current)) {
      return;
    }
    setPending({ title: next, from: saved });
    void docs.renameDoc(docId, next).then((error) => {
      if (error !== null) {
        setPending((current) => (current?.title === next ? null : current));
      }
    });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.blur();
      editorRef.current?.focus("start");
    } else if (event.key === "Escape") {
      event.preventDefault();
      cancel.current = true;
      event.currentTarget.blur();
    }
  };
  return (
    <h1 className="flex">
      <textarea
        ref={titleRef}
        aria-label="Title"
        rows={1}
        value={editing ? draft : shown}
        placeholder="Untitled"
        maxLength={docTitleMaxLength}
        spellCheck={false}
        onFocus={() => {
          base.current = shown;
          setDraft(shown);
          setEditing(true);
        }}
        onChange={(event) => setDraft(event.target.value.replace(/\n/g, " "))}
        onBlur={() => {
          const cancelled = cancel.current;
          cancel.current = false;
          setEditing(false);
          if (!cancelled) {
            commit();
          }
        }}
        onKeyDown={onKeyDown}
        className={`${titleClass} resize-none overflow-hidden bg-transparent outline-none field-sizing-content placeholder:text-muted-foreground/50`}
      />
    </h1>
  );
}

/** "Edited 5 minutes ago": when the doc's text last changed, and nothing about who. */
function EditedLine({ editedAt }: { editedAt: string }) {
  const now = useNow(60_000);
  const then = Date.parse(editedAt);
  return (
    <p className="pt-2.5 pb-[26px] text-[13px]/5 text-muted-foreground">
      {Number.isNaN(then) ? "Edited" : `Edited ${relativeTime(then, now)}`}
    </p>
  );
}

const openLink = (href: string) => {
  window.zeke
    .openMessageLink(href)
    .catch((error: unknown) => console.error("Could not open a link", error));
};

/**
 * The doc's body. Renders only when its `Y.Doc` is replaced or what the
 * person may do changes; never for typing, a room's edit or the unsent
 * count.
 */
const DocBody = memo(function DocBody({
  store,
  editorRef,
}: {
  store: DocSessionStore;
  editorRef: RefObject<DocEditorHandle | null>;
}) {
  const ydoc = useDocSessionValue(store, (snapshot) => snapshot.ydoc);
  const mode = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, undefined).bodyMode,
  );
  if (ydoc === null) {
    return null;
  }
  return (
    <DocEditor
      ydoc={ydoc}
      mode={mode}
      editorRef={editorRef}
      onOpenLink={openLink}
      remoteCursors={store.cursors}
      onLocalCursorChange={store.sendCursor}
    />
  );
});

/**
 * Docs with no doc open: a calm line, and New doc. With no docs at all,
 * the line says so.
 */
export function DocsHome({ docs, notices }: { docs: DocsController; notices: ReactNode }) {
  const empty = docs.workspace !== undefined && docs.workspace.docs.length === 0;
  return (
    <main aria-label="Docs" className="flex min-w-0 flex-1 flex-col bg-background">
      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-6 text-center">
        {notices}
        <h1 className="font-display text-lg/6 font-bold text-foreground">
          {empty ? "No docs yet" : "Docs"}
        </h1>
        <p className="max-w-sm text-sm/5 text-muted-foreground">
          {empty
            ? "Write something down. A new doc is private until you share it."
            : "Pick a doc in the sidebar, or start a new one."}
        </p>
        <Button disabled={docs.creating} onClick={() => void docs.createDoc(null)}>
          <PlusIcon aria-hidden="true" />
          New doc
        </Button>
      </div>
    </main>
  );
}

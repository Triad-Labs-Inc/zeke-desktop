import {
  type CommentSelection,
  type DocChangeMark,
  type DocBlockCommentTarget,
  DocEditor,
  type DocEditorHandle,
  type DocImageAdapter,
  type DocLinkPreviewAdapter,
} from "@zeke/doc-editor";
import { docYjsFragmentName } from "@zeke/doc-format";
import { docImageUrl } from "@zeke/shared/docImageRules";
import { docTitleMaxLength } from "@zeke/shared/docRules";
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import * as Y from "yjs";
import { docNotDownloaded } from "../../docFileIpc.ts";
import type { DocEncoded } from "../../docsIpc.ts";
import type { DownloadFormatOf } from "../../downloadFormats.ts";
import { canDownloadDoc, docCapabilitiesOf, isEnded, rescueWhyOf } from "../lib/docCapabilities.ts";
import { type CommentFilter, openBlockCommentsOf, openCommentIdsOf } from "../lib/docComments.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import { relativeTime } from "../lib/relativeTime.ts";
import { canTakePrivateCopyOf, usePrivateCopy } from "../lib/studioPrivateCopy.ts";
import { useDocAgentRuns } from "../lib/useDocAgentRuns.ts";
import { type DocCommentsController, useDocComments } from "../lib/useDocComments.ts";
import { useDocMedia } from "../lib/useDocMedia.ts";
import { useDocVersions } from "../lib/useDocVersions.ts";
import type { CommentFocus, DocsController } from "../lib/useDocs.ts";
import { type DocSessionStore, useDocSessionValue } from "../lib/useDocSession.ts";
import { useNow } from "../lib/useNow.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { DocAgentBar } from "./doc-agent-bar.tsx";
import { DocGone } from "./doc-banners.tsx";
import { useDocumentAttempt, useDocumentFrame } from "./document-frame.tsx";
import { type CommentDraft, DocCommentsPanel } from "./doc-comments-panel.tsx";
import { DocHistoryPanel, DocVersionPreviewView } from "./doc-history-panel.tsx";
import { DocPageBar } from "./doc-page-bar.tsx";
import type { DocShareSources } from "../lib/docShare.ts";
import { DocImageViewer } from "./doc-image-viewer.tsx";
import { acceptOutsideFileDragOver, FileDropFrame, takeOutsideDroppedFiles } from "./file-drop.tsx";
import { Notice } from "./notice.tsx";
import { PrivateCopyNotice } from "./private-copy-notice.tsx";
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
 *
 * Someone who may comment gets the comments beside the doc
 * (`DocCommentsPanel`). A viewer gets nothing of them: no comments are
 * read, nothing in the bar, no marks in the text; a role that drops to
 * view while the doc is open closes them at once.
 *
 * Someone who may edit the doc gets its History from the ⋯ menu
 * (`DocHistoryPanel`); a role that drops below edit closes it, and any
 * version shown, at once. A version picked there shows read-only in place of
 * the doc, from a `Y.Doc` of its own; the open doc's session and editor
 * stay as they are underneath, hidden. At most one panel shows beside
 * the doc: opening one closes the other.
 *
 * Images and link previews go through the main process (`useDocMedia`):
 * anyone who may open the doc sees them, an editor adds them. An image
 * opens large in the doc's own lightbox (`DocImageViewer`). Someone who
 * may comment can comment on an image as a whole: the comment names its
 * block, never marks text, and the image shows how many open comments it
 * has.
 *
 * Anyone who can open the doc can take a private copy of it to Studio
 * (`usePrivateCopy`, E30): the window's own copy of the doc as it is then,
 * with nothing written to the doc or its room.
 */
export function DocPage(props: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  notices: ReactNode;
  /** The people and channels the share menu offers. */
  shareSources: DocShareSources;
}) {
  const { attempt, reopen } = useDocumentAttempt();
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
  const { store, listed, doc, title, gone, banners, space } = useDocumentFrame(entry, docs, docId);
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
      // A new Space doc is named "Untitled doc": typing replaces the name.
      titleRef.current?.select();
    }
  }, [focusRequest]);

  const listedRole = doc?.role;
  const canComment = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, listedRole).canComment,
  );
  const comments = useDocComments({
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
    docId,
    canComment,
  });
  const side = useCommentsSide(canComment, comments, editorRef);
  const canEditBody = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, undefined).bodyMode === "edit",
  );
  const readOnly = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, listedRole).readOnly,
  );
  const media = useDocMedia({
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
    docId,
    canEdit: canEditBody,
  });
  const canSeeHistory = useDocSessionValue(
    store,
    (snapshot) => docCapabilitiesOf(snapshot.state, listedRole).canSeeHistory,
  );
  const agentRuns = useDocAgentRuns({
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
    docId,
    isInSpace: gone === null && typeof doc?.spaceId === "string",
    // By the listed role until the doc's session says, or each opening would read the runs twice.
    canEdit: canSeeHistory,
  });
  const scroller = useRef<HTMLDivElement>(null);
  /** What the person reads stays where it is; at the very top it may move down instead. */
  const keepPlace = useCallback((by: number) => {
    if (scroller.current !== null && scroller.current.scrollTop > 0) {
      scroller.current.scrollTop += by;
    }
  }, []);
  const scrollToChange = useCallback((runId: string) => {
    editorRef.current?.scrollToChange(runId);
  }, []);
  const focusBody = useCallback(() => editorRef.current?.getEditor().view.focus(), []);
  const viewsOnly = useDocSessionValue(store, (snapshot) => snapshot.state?.role === "view");
  useCommentFocus(
    docs.commentFocus !== null && docs.commentFocus.docId === docId ? docs.commentFocus : null,
    canComment,
    viewsOnly,
    comments,
    side.focusComment,
    docs.clearCommentFocus,
  );

  const history = useHistorySide(side.open, side.close, canSeeHistory);
  const historyOpen = history.open && gone === null && canSeeHistory;
  const versions = useDocVersions({
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
    docId,
    open: historyOpen,
  });
  const preview = historyOpen ? versions.preview : null;
  // The doc this page shows, or `null` once it is gone: a copy that
  // answers after the person left the doc does not pull them to it.
  const shownDocId = useRef<string | null>(docId);
  useEffect(() => {
    shownDocId.current = docId;
    return () => {
      shownDocId.current = null;
    };
  }, [docId]);
  const openAsNewDoc = async (versionId: string) => {
    const answer = await versions.openAsNewDoc(versionId);
    if (!answer.ok) {
      return answer.error;
    }
    if (shownDocId.current !== docId) {
      return null;
    }
    history.close();
    docs.open(answer.doc.id);
    return null;
  };

  const privateCopy = useDocPrivateCopy(entry, store, docId, doc, title, space?.name ?? null);

  const download = useDocDownload(entry, store, docId, () => titleRef.current?.value ?? title);

  const canDropImages = canEditBody && preview === null;
  return (
    <main
      aria-label={docTitleOf(title)}
      // `ph-no-capture`: a document never reaches session replay (`lib/analytics.ts`).
      className="ph-no-capture relative flex min-w-0 flex-1 bg-background"
    >
      <PrivateCopyNotice
        copy={privateCopy.copy}
        docKind="doc"
        title={docTitleOf(title)}
        spaceName={space?.name ?? null}
      />
      <div className="flex min-w-0 flex-1 flex-col">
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
          onHistory={canSeeHistory ? history.show : null}
          comments={
            canComment ? { open: side.open, count: side.openIds.size, onToggle: side.toggle } : null
          }
          readOnly={readOnly}
          onPrivateCopy={privateCopy.ask}
          onDownload={gone === null && preview === null ? download.run : null}
        />
        {preview === null ? null : (
          <DocVersionPreviewView
            preview={preview}
            onBack={() => versions.select(null)}
            onOpenAsNewDoc={openAsNewDoc}
            onOpenLink={openLink}
            imageAdapter={media.readOnlyImageAdapter}
            linkPreviewAdapter={media.readOnlyLinkPreviewAdapter}
          />
        )}
        <div
          hidden={preview !== null}
          onDragOver={canDropImages ? acceptOutsideFileDragOver : undefined}
          onDrop={
            canDropImages
              ? (event) => {
                  const files = takeOutsideDroppedFiles(event);
                  if (files !== null) {
                    editorRef.current?.uploadImages(files);
                  }
                }
              : undefined
          }
          className="relative flex min-h-0 flex-1 flex-col"
        >
          {canDropImages ? <FileDropFrame /> : null}
          {agentRuns.runs === null ? null : (
            <DocAgentBar
              viewerId={entry.accountId}
              view={agentRuns.view}
              runs={agentRuns.runs}
              canUndo={canEditBody}
              onResize={keepPlace}
              onScrollToChange={scrollToChange}
              onLeave={focusBody}
            />
          )}
          <div ref={scroller} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            {notices === null ? null : <div className="px-6 pt-2">{notices}</div>}
            {download.said === null ? null : (
              <div className="flex items-center gap-3 px-6 pt-2 text-detail">
                {download.said.kind === "problem" ? (
                  <Notice text={download.said.text} />
                ) : (
                  <p role="status" className="text-muted-foreground">
                    {download.said.text}
                  </p>
                )}
                {download.said.kind === "working" ? null : (
                  <Button variant="ghost" size="sm" onClick={download.dismiss}>
                    Dismiss
                  </Button>
                )}
              </div>
            )}
            {media.notice === null ? null : (
              <div className="flex items-center gap-3 px-6 pt-2 text-detail">
                <Notice text={media.notice} />
                <Button variant="ghost" size="sm" onClick={media.clearNotice}>
                  Dismiss
                </Button>
              </div>
            )}
            {gone !== null ? (
              <DocGone status={gone} />
            ) : (
              <div className="px-6 pt-7 pb-24">
                <article className="mx-auto flex w-full max-w-[680px] flex-col">
                  {banners}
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
                  <DocBody
                    store={store}
                    editorRef={editorRef}
                    openCommentIds={side.openIds}
                    activeCommentId={side.activeCommentId}
                    draftCommentRange={side.draftRange}
                    showComments={canComment}
                    changeMarks={agentRuns.view.marks}
                    onRequestComment={canComment ? side.requestComment : undefined}
                    onSelectComment={side.selectFromDoc}
                    imageAdapter={media.imageAdapter}
                    linkPreviewAdapter={media.linkPreviewAdapter}
                    openBlockComments={side.openBlockComments}
                    draftCommentBlockId={side.draftBlockId}
                    onRequestBlockComment={canComment ? side.requestBlockComment : undefined}
                  />
                </article>
              </div>
            )}
          </div>
        </div>
      </div>
      {canComment && side.open && gone === null ? (
        <DocCommentsPanel
          comments={comments}
          people={shareSources.people}
          you={{
            userId: entry.accountId,
            name: shareSources.people.find((person) => person.isYou)?.name ?? "You",
          }}
          draft={side.draft}
          draftKey={side.draftKey}
          onDraftDone={side.endDraft}
          activeCommentId={side.activeCommentId}
          onSelectComment={side.selectFromList}
          focusRequest={side.focusRequest}
          filter={side.filter}
          onFilter={side.setFilter}
          onClose={side.close}
        />
      ) : null}
      {historyOpen ? (
        <DocHistoryPanel versions={versions} currentTitle={title} onClose={history.close} />
      ) : null}
      {media.lightbox === null ? null : (
        <DocImageViewer
          key={media.lightbox.blockId}
          image={media.lightbox}
          src={docImageUrl({
            accountId: entry.accountId,
            workspaceId: entry.workspace.id,
            docId,
            imageId: media.lightbox.imageId,
          })}
          copyImageAt={(x, y) => window.zeke.copyImageAt(x, y)}
          onSave={() =>
            media.lightbox === null
              ? Promise.resolve({ kind: "canceled" as const })
              : media.saveImage(media.lightbox)
          }
          onClose={media.closeLightbox}
        />
      )}
    </main>
  );
}

/**
 * "Take a private copy" (#441, E30) of this doc: the window's Yjs copy as
 * it is when the person confirms goes to main, which saves it into
 * Studio's library. `ask` is `null` while a copy cannot be taken
 * (`canTakePrivateCopyOf`): opening, gone, or a newer format.
 */
function useDocPrivateCopy(
  entry: AccountWorkspace,
  store: DocSessionStore,
  docId: string,
  doc: DocEncoded | undefined,
  title: string,
  spaceName: string | null,
) {
  const state = useDocSessionValue(store, (snapshot) => snapshot.state);
  const ydoc = useDocSessionValue(store, (snapshot) => snapshot.ydoc);
  const copy = usePrivateCopy(
    {
      accountId: entry.accountId,
      workspaceId: entry.workspace.id,
      docId,
      docKind: "doc",
      title: docTitleOf(title),
      spaceId: doc?.spaceId ?? null,
      spaceName,
    },
    () => (ydoc === null ? null : Y.encodeStateAsUpdate(ydoc)),
  );
  const can = canTakePrivateCopyOf("doc", state, ydoc !== null);
  return { copy, ask: can && copy.status.step !== "saving" ? copy.ask : null };
}

/**
 * Whether the doc can be downloaded now (`canDownloadDoc`). Renders only when
 * that changes, never for what is typed.
 */
function useCanDownload(store: DocSessionStore, ydoc: Y.Doc | null) {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const stop = store.subscribe(onChange);
      ydoc?.on("update", onChange);
      return () => {
        stop();
        ydoc?.off("update", onChange);
      };
    },
    [store, ydoc],
  );
  return useSyncExternalStore(subscribe, () => {
    const { state, error } = store.get();
    const hasContent = ydoc !== null && ydoc.getXmlFragment(docYjsFragmentName).length > 0;
    return canDownloadDoc({ state, error, hasContent });
  });
}

/**
 * Download of this doc: the window's Yjs copy as it is then, edits not yet
 * sent among them, goes to main, which writes the file and asks where to
 * save it. `run` is `null` until the doc is here (`canDownloadDoc`) and while one is under way.
 */
function useDocDownload(
  entry: AccountWorkspace,
  store: DocSessionStore,
  docId: string,
  /** The title as the page shows it, one just typed among them. */
  readTitle: () => string,
) {
  const ydoc = useDocSessionValue(store, (snapshot) => snapshot.ydoc);
  const isReady = useCanDownload(store, ydoc);
  const [said, setSaid] = useState<{
    readonly kind: "working" | "left-out" | "problem";
    readonly text: string;
  } | null>(null);
  const run =
    ydoc === null || !isReady || said?.kind === "working"
      ? null
      : (format: DownloadFormatOf<"doc">) => {
          setSaid({ kind: "working", text: "Preparing the download…" });
          window.zeke
            .downloadDoc({
              accountId: entry.accountId,
              workspaceId: entry.workspace.id,
              docId,
              title: readTitle(),
              format,
              update: Y.encodeStateAsUpdate(ydoc),
            })
            .then(
              (answer) =>
                setSaid(
                  answer.status === "error"
                    ? { kind: "problem", text: answer.message }
                    : answer.status === "saved" && answer.warnings.length > 0
                      ? { kind: "left-out", text: answer.warnings.join(" ") }
                      : null,
                ),
              () => setSaid({ kind: "problem", text: docNotDownloaded }),
            );
        };
  return { run, said, dismiss: () => setSaid(null) };
}

const noCommentIds: ReadonlySet<string> = new Set();
const noBlockComments: ReadonlyMap<string, ReadonlyArray<string>> = new Map();

/**
 * Whether the History shows beside the doc. Showing it closes the
 * comments; the comments opening (their button, a comment picked in the
 * doc) closes it, in the render they open, and so does the person's role
 * dropping below edit (`canSeeHistory`), so it stays closed if the role
 * comes back.
 */
function useHistorySide(commentsOpen: boolean, closeComments: () => void, canSeeHistory: boolean) {
  const [open, setOpen] = useState(false);
  const [commentsWereOpen, setCommentsWereOpen] = useState(commentsOpen);
  if (commentsWereOpen !== commentsOpen) {
    setCommentsWereOpen(commentsOpen);
    if (commentsOpen && open) {
      setOpen(false);
    }
  }
  if (!canSeeHistory && open) {
    setOpen(false);
  }
  const show = useCallback(() => {
    closeComments();
    setOpen(true);
  }, [closeComments]);
  const close = useCallback(() => setOpen(false), []);
  return { open, show, close };
}

/**
 * Shows the comment `focus` asks for (an Inbox doc comment) once the
 * comments have loaded: once per request, and only for someone who may
 * comment. Set while rendering, React's way to follow a value without an
 * effect. Once shown, or once the doc's room says the person only views,
 * the request is cleared (`clearCommentFocus`), so opening the doc again
 * later never replays it.
 */
function useCommentFocus(
  focus: CommentFocus | null,
  canComment: boolean,
  viewsOnly: boolean,
  comments: DocCommentsController,
  focusComment: (commentId: string, resolved: boolean) => void,
  clearCommentFocus: (request: number) => void,
) {
  const [handled, setHandled] = useState<number | null>(null);
  if (focus !== null && focus.request !== handled && canComment && !comments.loading) {
    setHandled(focus.request);
    const comment = comments.comments.find((each) => each.id === focus.commentId);
    focusComment(focus.commentId, comment !== undefined && comment.resolvedAt !== null);
  }
  const request = focus?.request ?? null;
  const done = request !== null && (request === handled || (viewsOnly && !canComment));
  // The request lives in `useDocs`' state, a parent's: cleared after render.
  useEffect(() => {
    if (done && request !== null) {
      clearCommentFocus(request);
    }
  }, [done, request, clearCommentFocus]);
}

/**
 * What the comments beside the doc show: whether they are open, the new
 * comment being written and its text in the doc, the selected comment,
 * and the filter. All of it is dropped, in the same render, once the
 * person may only view.
 */
function useCommentsSide(
  canComment: boolean,
  comments: DocCommentsController,
  editorRef: RefObject<DocEditorHandle | null>,
) {
  const [open, setOpen] = useState(false);
  // The draft and its key change together: a send still out for an
  // earlier draft ends only that draft (`endDraft`), never a newer one. A
  // draft on text has its range in the doc; one on an image, its block.
  const [draft, setDraft] = useState<{
    readonly key: number;
    readonly draft: CommentDraft;
    readonly range: { readonly from: number; readonly to: number } | null;
  } | null>(null);
  const lastDraftKey = useRef(0);
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [filter, setFilter] = useState<CommentFilter>("open");
  const [focusRequest, setFocusRequest] = useState(0);
  if (!canComment && (open || draft !== null || activeCommentId !== null)) {
    setOpen(false);
    setDraft(null);
    setActiveCommentId(null);
  }
  const openIds = useMemo(
    () => (canComment ? openCommentIdsOf(comments.comments) : noCommentIds),
    [canComment, comments.comments],
  );
  const openBlockComments = useMemo(
    () => (canComment ? openBlockCommentsOf(comments.comments) : noBlockComments),
    [canComment, comments.comments],
  );

  const requestComment = useCallback((selection: CommentSelection) => {
    setOpen(true);
    setFilter("open");
    setActiveCommentId(null);
    lastDraftKey.current += 1;
    setDraft({
      key: lastDraftKey.current,
      draft: { quote: selection.text, anchor: selection.anchor, targetBlockId: null },
      range: { from: selection.from, to: selection.to },
    });
  }, []);
  // An image as a whole: no text is marked, and the composer takes the focus.
  const requestBlockComment = useCallback((target: DocBlockCommentTarget) => {
    setOpen(true);
    setFilter("open");
    setActiveCommentId(null);
    lastDraftKey.current += 1;
    setDraft({
      key: lastDraftKey.current,
      draft: { quote: target.quote, anchor: null, targetBlockId: target.blockId },
      range: null,
    });
  }, []);
  const endDraft = useCallback((key: number) => {
    setDraft((current) => (current?.key === key ? null : current));
  }, []);
  const selectFromDoc = useCallback((commentId: string) => {
    setOpen(true);
    setFilter("open");
    setActiveCommentId(commentId);
    setFocusRequest((current) => current + 1);
  }, []);
  // From the Inbox: the comment selected, under the filter that lists it,
  // its card focused (which scrolls it into view) and its text in view.
  const [scrollTo, setScrollTo] = useState<{ readonly commentId: string } | null>(null);
  const focusComment = useCallback((commentId: string, resolved: boolean) => {
    setOpen(true);
    setDraft(null);
    setFilter(resolved ? "resolved" : "open");
    setActiveCommentId(commentId);
    setFocusRequest((current) => current + 1);
    // A resolved comment has no mark in the text to bring into view.
    setScrollTo(resolved ? null : { commentId });
  }, []);
  useEffect(() => {
    if (scrollTo !== null) {
      editorRef.current?.scrollToComment(scrollTo.commentId);
    }
  }, [scrollTo, editorRef]);
  const selectFromList = useCallback(
    (commentId: string) => {
      setActiveCommentId(commentId);
      editorRef.current?.scrollToComment(commentId);
    },
    [editorRef],
  );
  const close = useCallback(() => {
    setOpen(false);
    setDraft(null);
    setActiveCommentId(null);
  }, []);
  const toggle = useCallback(() => {
    if (open) {
      close();
    } else {
      setOpen(true);
    }
  }, [open, close]);

  return {
    open: canComment && open,
    openIds,
    openBlockComments,
    draft: canComment ? (draft?.draft ?? null) : null,
    draftKey: draft?.key ?? 0,
    draftRange: canComment ? (draft?.range ?? null) : null,
    draftBlockId: canComment ? (draft?.draft.targetBlockId ?? null) : null,
    activeCommentId: canComment && open ? activeCommentId : null,
    filter,
    setFilter,
    focusRequest,
    requestComment,
    requestBlockComment,
    endDraft,
    selectFromDoc,
    selectFromList,
    focusComment,
    close,
    toggle,
  };
}

const titleClass =
  "w-full font-display text-display font-bold tracking-[-0.01em] text-foreground wrap-anywhere";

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
        className={`${titleClass} resize-none overflow-hidden bg-transparent outline-none field-sizing-content placeholder:text-muted-foreground`}
      />
    </h1>
  );
}

/** "Edited 5 minutes ago": when the doc's text last changed, and nothing about who. */
function EditedLine({ editedAt }: { editedAt: string }) {
  const now = useNow(60_000);
  const then = Date.parse(editedAt);
  return (
    <p className="pt-2.5 pb-[26px] text-detail text-muted-foreground">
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
  openCommentIds,
  activeCommentId,
  draftCommentRange,
  showComments,
  changeMarks,
  onRequestComment,
  onSelectComment,
  imageAdapter,
  linkPreviewAdapter,
  openBlockComments,
  draftCommentBlockId,
  onRequestBlockComment,
}: {
  store: DocSessionStore;
  editorRef: RefObject<DocEditorHandle | null>;
  openCommentIds: ReadonlySet<string>;
  activeCommentId: string | null;
  draftCommentRange: { readonly from: number; readonly to: number } | null;
  /** Whether the person may comment, even while the body only reads. */
  showComments: boolean;
  /** What an agent changed, while someone looks at it. */
  changeMarks: ReadonlyArray<DocChangeMark>;
  /** Only for someone who may comment. */
  onRequestComment: ((selection: CommentSelection) => void) | undefined;
  onSelectComment: (commentId: string) => void;
  imageAdapter: DocImageAdapter;
  linkPreviewAdapter: DocLinkPreviewAdapter;
  /** The open comments on whole blocks (images), by block; empty for a viewer. */
  openBlockComments: ReadonlyMap<string, ReadonlyArray<string>>;
  draftCommentBlockId: string | null;
  /** Only for someone who may comment. */
  onRequestBlockComment: ((target: DocBlockCommentTarget) => void) | undefined;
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
      onLocalCursorChange={(cursor) =>
        store.sendPlace(cursor === null ? null : { kind: "text", ...cursor })
      }
      openCommentIds={openCommentIds}
      activeCommentId={activeCommentId}
      draftCommentRange={draftCommentRange}
      showComments={showComments}
      changeMarks={changeMarks}
      onSelectComment={onSelectComment}
      imageAdapter={imageAdapter}
      linkPreviewAdapter={linkPreviewAdapter}
      openBlockComments={openBlockComments}
      draftCommentBlockId={draftCommentBlockId}
      {...(onRequestComment === undefined ? {} : { onRequestComment })}
      {...(onRequestBlockComment === undefined ? {} : { onRequestBlockComment })}
    />
  );
});

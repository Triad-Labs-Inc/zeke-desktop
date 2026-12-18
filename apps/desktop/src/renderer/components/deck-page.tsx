import { docImageUrl } from "@zeke/shared/docImageRules";
import { docTitleMaxLength } from "@zeke/shared/docRules";
import {
  collectReferencedSlideAssetIds,
  type StudioSlideResolvedAsset,
  type StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { DeckCommentAnchorPlace } from "@zeke/doc-format/deckEditing";
import { LockIcon } from "lucide-react";
import type { DocEncoded } from "../../docsIpc.ts";
import { buildSlideCommentAnchor, deckCommentsView } from "../lib/deckComments.ts";
import { docCapabilitiesOf } from "../lib/docCapabilities.ts";
import { slideOfPerson } from "../lib/deckPresence.ts";
import { docTitleOf, spaceIdOf } from "../lib/docsSidebar.ts";
import { slideOfSearchExcerpt, takeDeckSearchHit } from "../lib/deckSearchHit.ts";
import type { DocShareSources, SharePerson } from "../lib/docShare.ts";
import { relativeTime } from "../lib/relativeTime.ts";
import { deckPageViewOf, type SpaceDeck } from "../lib/spaceDeck.ts";
import { makeSpaceDeckOutput } from "../lib/spaceDeckOutput.ts";
import { type DocCommentsController, useDocComments } from "../lib/useDocComments.ts";
import { useDeckCommentAnchors } from "../lib/useDeckCommentAnchors.ts";
import type { CommentFocus, DocsController } from "../lib/useDocs.ts";
import {
  type DocSessionSnapshot,
  type DocSessionStore,
  shallowEqual,
  useDocSessionValue,
} from "../lib/useDocSession.ts";
import { useSessionDeckPresence } from "../lib/useDeckPresence.ts";
import { useDocVersions } from "../lib/useDocVersions.ts";
import { useNow } from "../lib/useNow.ts";
import { useSpaceDeck, useSpaceSlidesSession } from "../lib/useSpaceDeck.ts";
import { useDeckPrivateCopy } from "../lib/useDeckPrivateCopy.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { docBannerWords, docNoticeOf } from "./doc-banners.tsx";
import {
  DeckBars,
  deckBarOf,
  DeckGone,
  deckToolbarDimmedOf,
  SavedCopyNotice,
} from "./deck-banners.tsx";
import type { AnchoredCommentsMode } from "./anchored-comments-panel.tsx";
import { DeckCommentsPanel } from "./deck-comments-panel.tsx";
import {
  type DeckCommentsButtonState,
  DeckHeaderActions,
  DeckMenuItems,
} from "./deck-page-actions.tsx";
import { DeckVersionPreview } from "./deck-version-preview.tsx";
import { type DocDialogRequest, DocDialogs } from "./doc-dialogs.tsx";
import { DocHistoryPanel } from "./doc-history-panel.tsx";
import { KindTile, SpaceIcon } from "./doc-kind-mark.tsx";
import { EditorPresence, type PresencePick } from "./doc-presence.tsx";
import { PrivateCopyNotice } from "./private-copy-notice.tsx";
import { syncWordOf } from "./doc-save-word.tsx";
import {
  DocumentFrame,
  type DocumentFrameState,
  useDocumentAttempt,
  useDocumentFrame,
} from "./document-frame.tsx";
import type { SlideCommentMarks } from "./studio/studio-slides-comment-pins.tsx";
import {
  type SlidesToolbarSlot,
  type StudioSlidesComments,
  StudioSlidesEditor,
} from "./studio/studio-slides-editor.tsx";
import { StudioSlidesRoleBar } from "./studio/studio-slides-role-bar.tsx";
import { Button } from "./ui/button.tsx";

/**
 * A deck in a Space: Studio's Slides editor over the window's Yjs copy of
 * the doc (`useSpaceSlidesSession`), under the deck's own header. Edits
 * merge as people type and offline ones wait in main, so there is never a
 * conflict to settle (no Reload latest or Reapply).
 *
 * Someone who may comment on a deck in a Space gets its comments
 * (`useDeckComments`): a Comments button in the header, a Comments tab
 * (an editor's) or the whole right panel (a commenter's, C18), and pins
 * on the slide. A viewer, and a private deck, get nothing of them: no
 * comments are read and nothing shows.
 *
 * Opens on mount, closes on unmount; the caller keys it by account,
 * workspace and doc. Each Try again is a page and a session of its own.
 */
export function DeckPage(props: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  notices: ReactNode;
  /** The workspace's people, for `@` in comments. */
  shareSources: DocShareSources;
}) {
  const { attempt, reopen } = useDocumentAttempt();
  // The search hit that opened it, taken once for the page, not each attempt.
  const [searchExcerpt] = useState(() => takeDeckSearchHit(props.docId));
  return <OpenDeckPage key={attempt} {...props} searchExcerpt={searchExcerpt} onReopen={reopen} />;
}

function OpenDeckPage({
  entry,
  docs,
  docId,
  notices,
  shareSources,
  searchExcerpt,
  onReopen,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  notices: ReactNode;
  shareSources: DocShareSources;
  searchExcerpt: string | null;
  onReopen: () => void;
}) {
  // Offline is said in the header's status line, with its count (`DeckStatusLine`).
  const frame = useDocumentFrame(entry, docs, docId, { kind: "slides" });
  const ydoc = useDocSessionValue(frame.store, (snapshot) => snapshot.ydoc);
  const spaceDeck = useSpaceDeck(ydoc);
  // The slide shown, kept across a new copy (refused edits dropped), so the editor reopens there.
  const slideShown = useMemo(() => latestValue<string | undefined>(undefined), []);
  const title = docTitleOf(frame.title);
  const comments = useDeckComments({ entry, docId, frame, ydoc });
  const history = useDeckHistory({
    entry,
    docs,
    docId,
    frame,
    commentsOpen: comments.side.open,
    closeComments: comments.side.close,
  });
  // One dialog for the header's buttons and either ⋯ (Move, Make private, Delete).
  const [dialog, setDialog] = useState<DocDialogRequest | null>(null);
  const privateCopy = useDeckPrivateCopy(
    frame.store,
    {
      accountId: entry.accountId,
      workspaceId: entry.workspace.id,
      docId,
      title,
      spaceId: frame.doc?.spaceId ?? null,
      spaceName: frame.space?.name ?? null,
    },
    ydoc,
    spaceDeck,
  );
  const sessionRole = useDocSessionValue(frame.store, (snapshot) => snapshot.state?.role ?? null);
  const role = sessionRole ?? frame.doc?.role;
  const actions = deckActionsOf({
    entry,
    docs,
    doc: frame.doc,
    history,
    ask: setDialog,
    readOnly: role === "view" || role === "comment",
    onPrivateCopy: privateCopy.ask,
  });
  // The confirmation and toast of a private copy (E30), for this person alone.
  const privateCopyNotice = (
    <PrivateCopyNotice
      copy={privateCopy.copy}
      docKind="slides"
      title={title}
      spaceName={frame.space?.name ?? null}
      count={privateCopy.slideCount}
    />
  );
  // The confirmation (a dialog) stays mounted here, outside `DeckBody`, so a
  // new copy of the deck (`key={ydoc.guid}`) keeps the name typed into it;
  // the toast sits inside the page's frame, at its bottom left.
  const confirmingCopy = privateCopy.copy.status.step === "confirming";
  const dialogs = (
    <>
      <DocDialogs request={dialog} docs={docs} onClose={() => setDialog(null)} />
      {confirmingCopy ? privateCopyNotice : null}
    </>
  );
  if (spaceDeck === null || ydoc === null) {
    return (
      <>
        <DocumentFrame
          frame={frame}
          header={<DeckHeaderBar frame={frame} docs={docs} docId={docId} actions={actions.bar} />}
          notices={notices}
        >
          <DeckHistoryArea history={history}>
            <DeckLoading title={title} />
          </DeckHistoryArea>
        </DocumentFrame>
        {dialogs}
      </>
    );
  }
  return (
    <>
      <DeckBody
        // A new copy (after unsent edits were discarded): a new editor, with its own undo.
        key={ydoc.guid}
        entry={entry}
        docs={docs}
        docId={docId}
        notices={notices}
        frame={frame}
        spaceDeck={spaceDeck}
        searchExcerpt={searchExcerpt}
        slideShown={slideShown}
        history={history}
        actions={actions}
        privateCopyNotice={confirmingCopy ? null : privateCopyNotice}
        comments={comments}
        people={shareSources.people}
        onReopen={onReopen}
      />
      {dialogs}
    </>
  );
}

/** The deck's actions (`DeckHeaderActions`), in the editor's header and the plain page's. */
interface DeckActions {
  /** The plain page's header (loading, failed, no slides, gone), with a ⋯ of its own. */
  readonly bar: ReactNode;
  /** The editor's header, before Present and the editor's ⋯, with its Comments button if any. */
  readonly editor: (comments: DeckCommentsButtonState | null) => ReactNode;
  /** The deck's items at the end of the editor's ⋯, once the list has the deck. */
  readonly menu: ((then: (run: () => void) => void) => ReactNode) | undefined;
}

function deckActionsOf({
  entry,
  docs,
  doc,
  history,
  ask,
  readOnly,
  onPrivateCopy,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  doc: DocEncoded | undefined;
  history: DeckHistory;
  ask: (request: DocDialogRequest) => void;
  readOnly: boolean;
  onPrivateCopy: (() => void) | null;
}): DeckActions {
  const header = (withMenu: boolean, comments: DeckCommentsButtonState | null) => (
    <DeckHeaderActions
      entry={entry}
      doc={doc}
      docs={docs}
      readOnly={readOnly}
      historyOpen={history.open}
      onHistory={history.toggle}
      onPrivateCopy={onPrivateCopy}
      comments={comments}
      ask={ask}
      withMenu={withMenu}
    />
  );
  return {
    // No comments outside the editor (loading, failed, no slides): no slide to pin them to.
    bar: header(true, null),
    editor: (comments) => header(false, comments),
    menu:
      doc === undefined
        ? undefined
        : (then) => (
            <DeckMenuItems
              doc={doc}
              entry={entry}
              docs={docs}
              then={then}
              ask={ask}
              onPrivateCopy={onPrivateCopy}
              separated
            />
          ),
  };
}

/** A deck's History in the page (`useDeckHistory`): whether it is open, its panel and a version shown. */
interface DeckHistory {
  /** Whether the History is open. */
  readonly open: boolean;
  /** Opens or closes it; `null` for who may not edit the deck. */
  readonly toggle: (() => void) | null;
  /** The panel beside the deck while History is open. */
  readonly panel: ReactNode | undefined;
  /** The version previewed in the slides' place. */
  readonly cover: ReactNode | undefined;
}

/** Under B15's versions: a version is never written over the deck. */
const deckHistoryFootnote =
  "A version is never written over the deck. To bring back something that was removed, open an earlier version as a new deck, copy it from there and paste it into this deck.";

/**
 * The deck's History beside its slides, for who may edit it (B15): the
 * versions the server kept (`useDocVersions`, kind `slides`), one
 * previewed read-only in the slides' place. A role dropping below edit,
 * or the deck going, closes it, and it stays closed. "Open as a new
 * deck" makes a new private deck of the person's own and opens it; the
 * live deck is never touched. At most one of History and the comments
 * shows: opening one closes the other, as in Docs.
 */
function useDeckHistory({
  entry,
  docs,
  docId,
  frame,
  commentsOpen,
  closeComments,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  frame: DocumentFrameState;
  commentsOpen: boolean;
  closeComments: () => void;
}): DeckHistory {
  const listedRole = frame.doc?.role;
  const canSeeHistory = useDocSessionValue(
    frame.store,
    (snapshot) => docCapabilitiesOf(snapshot.state, listedRole).canSeeHistory,
  );
  const [wanted, setWanted] = useState(false);
  if (wanted && !canSeeHistory) {
    setWanted(false);
  }
  // The comments opening (their button, a pin, the Inbox) closes the History, in that render.
  const [commentsWereOpen, setCommentsWereOpen] = useState(commentsOpen);
  if (commentsWereOpen !== commentsOpen) {
    setCommentsWereOpen(commentsOpen);
    if (commentsOpen && wanted) {
      setWanted(false);
    }
  }
  const open = wanted && canSeeHistory && frame.gone === null;
  const versions = useDocVersions({
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
    docId,
    kind: "slides",
    open,
  });
  const place = useMemo(
    () => ({ accountId: entry.accountId, workspaceId: entry.workspace.id, docId }),
    [entry.accountId, entry.workspace.id, docId],
  );
  // The deck this page shows, or `null` once it is gone: a copy that
  // answers after the person left the deck does not pull them to it.
  const shownDocId = useRef<string | null>(docId);
  useEffect(() => {
    shownDocId.current = docId;
    return () => {
      shownDocId.current = null;
    };
  }, [docId]);
  const openAsNewDeck = async (versionId: string) => {
    const answer = await versions.openAsNewDoc(versionId);
    if (!answer.ok) {
      return answer.error;
    }
    if (shownDocId.current === docId) {
      setWanted(false);
      docs.open(answer.doc.id);
    }
    return null;
  };
  const preview = open ? versions.preview : null;
  return {
    open,
    toggle: canSeeHistory
      ? () => {
          if (!wanted) closeComments();
          setWanted(!wanted);
        }
      : null,
    panel: open ? (
      <DocHistoryPanel
        versions={versions}
        currentTitle={frame.title}
        onClose={() => setWanted(false)}
        footnote={deckHistoryFootnote}
      />
    ) : undefined,
    cover:
      preview === null ? undefined : (
        <DeckVersionPreview
          preview={preview}
          place={place}
          onBack={() => versions.select(null)}
          onOpenAsNewDeck={openAsNewDeck}
        />
      ),
  };
}

/**
 * A page outside the editor (loading, no slides) with the History beside
 * it, and a version previewed in its place, as the editor has them.
 */
function DeckHistoryArea({ history, children }: { history: DeckHistory; children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        {history.cover}
        <div hidden={history.cover !== undefined} className="flex min-h-0 flex-1 flex-col">
          {children}
        </div>
      </div>
      {history.panel}
    </div>
  );
}

const slideCountOf = (spaceDeck: SpaceDeck) => spaceDeck.deck().slides.length;

function DeckBody({
  entry,
  docs,
  docId,
  notices,
  frame,
  spaceDeck,
  searchExcerpt,
  slideShown,
  history,
  actions,
  privateCopyNotice,
  comments,
  people,
  onReopen,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  notices: ReactNode;
  frame: DocumentFrameState;
  spaceDeck: SpaceDeck;
  searchExcerpt: string | null;
  slideShown: LatestValue<string | undefined>;
  history: DeckHistory;
  actions: DeckActions;
  /** A private copy's confirmation and toast (`PrivateCopyNotice`), in the page's frame. */
  privateCopyNotice: ReactNode;
  comments: DeckComments;
  people: ReadonlyArray<SharePerson>;
  onReopen: () => void;
}) {
  const store = frame.store;
  const error = useDocSessionValue(store, (snapshot) => snapshot.error);
  const state = useDocSessionValue(store, (snapshot) => snapshot.state);
  const canEdit = state?.canEdit === true;
  const place = useMemo(
    () => ({ accountId: entry.accountId, workspaceId: entry.workspace.id, docId }),
    [entry.accountId, entry.workspace.id, docId],
  );
  // Read at each edit: a role lost before the re-render never writes into the copy.
  const canEditNow = useCallback(() => store.get().state?.canEdit === true, [store]);
  const session = useSpaceSlidesSession(spaceDeck, place, canEdit, canEditNow);
  const slideCount = useSyncExternalStore(spaceDeck.subscribe, () => slideCountOf(spaceDeck));
  const [everReady, setEverReady] = useState(false);
  const view = deckPageViewOf({ error, state, slideCount, everReady });
  if (view === "ready" && !everReady) {
    setEverReady(true);
  }
  const title = docTitleOf(frame.title);
  const header = <DeckHeaderBar frame={frame} docs={docs} docId={docId} actions={actions.bar} />;
  if (frame.gone !== null) {
    // Access removed with nothing to keep (C20b): the plain page, in its
    // words, with nothing left to share, move or delete.
    return (
      <DocumentFrame
        frame={{ ...frame, gone: null }}
        header={<DeckHeaderBar frame={frame} docs={docs} docId={docId} actions={null} />}
        notices={notices}
      >
        <DeckGone status={frame.gone} />
      </DocumentFrame>
    );
  }
  if (view === "ready" && slideCount > 0 && session !== null) {
    return (
      <DocumentFrame frame={frame} header={null} notices={null}>
        <DeckEditor
          userId={entry.accountId}
          frame={frame}
          docs={docs}
          docId={docId}
          place={place}
          notices={notices}
          spaceDeck={spaceDeck}
          session={session}
          title={title}
          searchExcerpt={searchExcerpt}
          slideShown={slideShown}
          history={history}
          actions={actions}
          comments={comments}
          people={people}
        />
        {privateCopyNotice}
      </DocumentFrame>
    );
  }
  return (
    <DocumentFrame frame={frame} header={header} notices={notices}>
      {privateCopyNotice}
      <DeckHistoryArea history={history}>
        {view === "failed" ? (
          <DeckFailed
            error={error}
            spaceName={frame.space?.name ?? null}
            onTryAgain={onReopen}
            onBackToSpace={frame.backToSpace}
          />
        ) : view === "loading" ? (
          <DeckLoading title={title} />
        ) : (
          <NoSlides
            spaceDeck={spaceDeck}
            session={session}
            canEdit={canEdit}
            canEditNow={canEditNow}
            // Its Undo keys rest while an older version shows in its place.
            keysResting={history.cover !== undefined}
            banners={<DeckBanners frame={frame} docs={docs} docId={docId} spaceDeck={spaceDeck} />}
          />
        )}
      </DeckHistoryArea>
    </DocumentFrame>
  );
}

function DeckEditor({
  userId,
  frame,
  docs,
  docId,
  place,
  notices,
  spaceDeck,
  session,
  title,
  searchExcerpt,
  slideShown,
  history,
  actions,
  comments,
  people,
}: {
  userId: string;
  frame: DocumentFrameState;
  docs: DocsController;
  docId: string;
  place: { readonly accountId: string; readonly workspaceId: string; readonly docId: string };
  notices: ReactNode;
  spaceDeck: SpaceDeck;
  session: NonNullable<ReturnType<typeof useSpaceSlidesSession>>;
  title: string;
  searchExcerpt: string | null;
  slideShown: LatestValue<string | undefined>;
  history: DeckHistory;
  actions: DeckActions;
  comments: DeckComments;
  people: ReadonlyArray<SharePerson>;
}) {
  const deck = useSyncExternalStore(session.subscribe, () => session.getSnapshot().deck);
  // The same object while the deck shows the same images.
  const pictureKey = [...collectReferencedSlideAssetIds(deck)].toSorted().join(" ");
  const resolvedAssets = useMemo(
    (): Readonly<Record<string, StudioSlideResolvedAsset>> =>
      Object.fromEntries(
        (pictureKey === "" ? [] : pictureKey.split(" ")).map((imageId) => [
          imageId,
          // Main's `zeke-file://` handler supplies the Content-Type.
          { dataUrl: docImageUrl({ ...place, imageId }), mimeType: "" },
        ]),
      ),
    [pictureKey, place],
  );
  // The same output across renames: a new one reads as the deck closing,
  // which ends presenter view (`useSlidesPresenting`). It reads the name
  // at each export instead, as the layout effect below last gave it.
  const titleNow = useMemo(() => latestValue(""), []);
  useLayoutEffect(() => {
    titleNow.set(title);
  }, [titleNow, title]);
  const output = useMemo(
    () =>
      makeSpaceDeckOutput({
        zeke: window.zeke,
        presenter: window.zeke,
        place,
        title: titleNow.get,
        readDeck: () => session.getSnapshot().deck,
      }),
    [place, session, titleNow],
  );
  const searchHit = useSearchHitSlide(frame.store, spaceDeck, searchExcerpt);
  // A new copy (refused edits dropped) reopens at the slide shown before.
  const [shownBefore] = useState(() => slideShown.get());
  const initialSlideId = shownBefore ?? searchHit.initialSlideId;
  const targetSlideId = shownBefore === undefined ? searchHit.targetSlideId : undefined;
  const { collaborators, onPlace } = useSessionDeckPresence(frame.store);
  // Kept the same as the others move: the editor's place goes through it.
  const onDeckPlace = useCallback(
    (slides: Parameters<typeof onPlace>[0]) => {
      if (slides !== null) slideShown.set(slides.slideId);
      onPlace(slides);
    },
    [onPlace, slideShown],
  );
  const presence = useMemo(
    () => ({ others: collaborators, onPlace: onDeckPlace }),
    [collaborators, onDeckPlace],
  );
  const role = useDocSessionValue(frame.store, (snapshot) => snapshot.state?.role ?? null);
  // A viewer's or commenter's line (C17, C18); else the toolbar, dimmed while
  // edits wait to be rescued or the deck is full (C20a, C21b).
  const readOnlyRole = role === "view" || role === "comment" ? role : undefined;
  const dimmed = useDocSessionValue(frame.store, deckToolbarDimmedOf);
  const spaceName = frame.space?.name ?? null;
  const renderToolbar = useCallback(
    (slot: SlidesToolbarSlot) =>
      readOnlyRole !== undefined ? (
        <StudioSlidesRoleBar
          role={readOnlyRole}
          spaceName={spaceName}
          zoom={slot.zoom}
          comment={slot.comment}
        />
      ) : dimmed ? (
        slot.dimmedToolbar
      ) : (
        slot.toolbar
      ),
    [dimmed, readOnlyRole, spaceName],
  );
  // A face clicked: its person's slide, once per click.
  const [jumpToSlide, setJumpToSlide] = useState<{
    readonly slideId: string;
    readonly serial: number;
  }>();
  const goToSlide = useCallback(
    (slideId: string) => setJumpToSlide((last) => ({ slideId, serial: (last?.serial ?? 0) + 1 })),
    [],
  );
  const pickFace = useMemo(
    (): PresencePick => ({
      label: (name) => `Go to ${name}'s slide`,
      of: (personId) => {
        const slideId = slideOfPerson(collaborators, personId);
        return slideId === undefined ? undefined : () => goToSlide(slideId);
      },
    }),
    [collaborators, goToSlide],
  );
  const editorComments = useDeckEditorComments({
    comments,
    deck,
    people,
    userId,
    goToSlide,
    focus: docs.commentFocus?.docId === docId ? docs.commentFocus : null,
    // A viewer or a private deck never shows an Inbox comment: the request is dropped.
    refusesFocus: role === "view" || isPrivateDeck(frame.doc),
    clearFocus: docs.clearCommentFocus,
  });
  return (
    <StudioSlidesEditor
      session={session}
      title={title}
      charts={noCharts}
      resolvedAssets={resolvedAssets}
      output={output}
      busy={false}
      headerLead={<DeckTitle frame={frame} docs={docs} docId={docId} edited />}
      headerTrail={
        <>
          {/* A private deck is its owner's alone: no faces (A7). */}
          {isPrivateDeck(frame.doc) ? null : (
            <EditorPresence store={frame.store} userId={userId} fadeWhileAway pick={pickFace} />
          )}
          <DeckSyncWord store={frame.store} />
          {actions.editor(
            editorComments === undefined
              ? null
              : {
                  open: editorComments.open,
                  openCount: editorComments.openCount,
                  onToggle: comments.side.toggle,
                },
          )}
        </>
      }
      belowHeader={
        <>
          {notices === null ? null : <div className="px-4 pt-2 empty:hidden">{notices}</div>}
          <DeckBanners frame={frame} docs={docs} docId={docId} spaceDeck={spaceDeck} />
        </>
      }
      {...(initialSlideId === undefined ? {} : { initialSlideId })}
      {...(targetSlideId === undefined ? {} : { targetSlideId })}
      {...(jumpToSlide === undefined ? {} : { jumpToSlide })}
      followSlideById
      presence={presence}
      selectable={role !== "view"}
      // The History takes the Format panel's place while it is open (B15).
      formatPanel={readOnlyRole === undefined && history.panel === undefined}
      renderToolbar={renderToolbar}
      {...(actions.menu === undefined ? {} : { moreMenu: actions.menu })}
      cover={history.cover}
      sidePanel={history.panel}
      {...(editorComments === undefined ? {} : { comments: editorComments })}
    />
  );
}

/** A Space deck's comments in its page (`useDeckComments`), for the editor and its header. */
interface DeckComments {
  /** Whether the person may comment on this deck now: a Space deck, never a viewer. */
  readonly enabled: boolean;
  readonly controller: DocCommentsController;
  /** Where each comment stands now in the window's copy, by comment id. */
  readonly anchors: ReadonlyMap<string, DeckCommentAnchorPlace>;
  readonly side: DeckCommentsSide;
  /** The window's copy of the deck, which a new comment's anchor is read against. */
  readonly ydoc: DocSessionSnapshot["ydoc"];
}

/**
 * The deck's comments, for someone who may comment on a deck in a Space.
 * A viewer, and a deck the list does not yet have in a Space (a private
 * one, or one still loading), read nothing: `isPrivateDeck` is false
 * while the list loads, so the Space is asked for instead.
 */
function useDeckComments({
  entry,
  docId,
  frame,
  ydoc,
}: {
  entry: AccountWorkspace;
  docId: string;
  frame: DocumentFrameState;
  ydoc: DocSessionSnapshot["ydoc"];
}): DeckComments {
  const doc = frame.doc;
  // The room's role only, never the list's: a list that still says edit
  // for someone the room now has as a viewer must not ask for comments.
  const canComment = useDocSessionValue(
    frame.store,
    (snapshot) => docCapabilitiesOf(snapshot.state, undefined).canComment,
  );
  const enabled = canComment && doc !== undefined && spaceIdOf(doc) !== null;
  const opensAtFirst = useDocSessionValue(
    frame.store,
    (snapshot) => snapshot.state?.role === "comment",
  );
  const controller = useDocComments({
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
    docId,
    canComment: enabled,
  });
  const anchors = useDeckCommentAnchors(ydoc, enabled);
  const side = useDeckCommentsSide(enabled, opensAtFirst);
  return { enabled, controller, anchors, side, ydoc };
}

/** What the comments beside the deck show, and how they open and close. */
interface DeckCommentsSide {
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
  readonly toggle: () => void;
  readonly close: () => void;
  /** This slide's threads, or the whole deck's. */
  readonly mode: AnchoredCommentsMode;
  readonly setMode: (mode: AnchoredCommentsMode) => void;
  /** The selected thread, while the comments show. */
  readonly activeCommentId: string | null;
  /** Selects a thread picked in the list. */
  readonly select: (commentId: string) => void;
  /** Opens the comments at a thread picked elsewhere (a pin, the Inbox) and focuses its card. */
  readonly focus: (commentId: string, mode?: AnchoredCommentsMode) => void;
  /** New each time the selected card should take the focus. */
  readonly focusRequest: number;
}

/**
 * Whether the comments show, and the thread selected. Until the person
 * opens or closes them, a commenter's show (C18: the comments are their
 * whole right panel) and an editor's do not. All of it is dropped, in
 * the same render, once the person may no longer comment.
 */
function useDeckCommentsSide(enabled: boolean, opensAtFirst: boolean): DeckCommentsSide {
  const [wanted, setWanted] = useState<boolean | null>(null);
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [mode, setMode] = useState<AnchoredCommentsMode>("scope");
  const [focusRequest, setFocusRequest] = useState(0);
  if (!enabled && (wanted !== null || activeCommentId !== null)) {
    setWanted(null);
    setActiveCommentId(null);
  }
  const open = enabled && (wanted ?? opensAtFirst);
  const setOpen = useCallback((next: boolean) => {
    setWanted(next);
    if (!next) setActiveCommentId(null);
  }, []);
  const close = useCallback(() => setOpen(false), [setOpen]);
  const toggle = useCallback(() => setOpen(!open), [setOpen, open]);
  const focus = useCallback((commentId: string, nextMode?: AnchoredCommentsMode) => {
    setWanted(true);
    setActiveCommentId(commentId);
    if (nextMode !== undefined) setMode(nextMode);
    setFocusRequest((current) => current + 1);
  }, []);
  return {
    open,
    setOpen,
    toggle,
    close,
    mode,
    setMode,
    activeCommentId: open ? activeCommentId : null,
    select: setActiveCommentId,
    focus,
    focusRequest,
  };
}

/**
 * The editor's comments (`StudioSlidesComments`), or `undefined` for who
 * may not comment: the deck's threads placed once (`deckCommentsView`)
 * for the header's count, the panel and the pins. A thread picked on
 * another slide brings its slide; an Inbox comment opens the comments at
 * it, on its slide, once they have loaded. A new comment's anchor is
 * read from the window's copy as it is sent; once made, the comments
 * open at it.
 */
function useDeckEditorComments({
  comments,
  deck,
  people,
  userId,
  goToSlide,
  focus,
  refusesFocus,
  clearFocus,
}: {
  comments: DeckComments;
  deck: StudioSlidesDeck;
  people: ReadonlyArray<SharePerson>;
  /** The person writing: this window's account. */
  userId: string;
  goToSlide: (slideId: string) => void;
  focus: CommentFocus | null;
  refusesFocus: boolean;
  clearFocus: (request: number) => void;
}): StudioSlidesComments | undefined {
  const { enabled, controller, anchors, side, ydoc } = comments;
  // The slide the editor shows, as it last said (`onSlideShown`).
  const [shownSlideId, setShownSlideId] = useState<string | null>(null);
  const view = useMemo(
    () => (enabled ? deckCommentsView(controller.comments, anchors, deck, shownSlideId) : null),
    [enabled, controller.comments, anchors, deck, shownSlideId],
  );
  const activeCommentId = side.activeCommentId;
  const sideFocus = side.focus;
  const sideSelect = side.select;
  const selectThread = useCallback(
    (commentId: string) => {
      sideSelect(commentId);
      const anchor = anchors.get(commentId);
      if (anchor !== undefined && anchor.slideId !== shownSlideId) goToSlide(anchor.slideId);
    },
    [sideSelect, anchors, shownSlideId, goToSlide],
  );
  const marks = useMemo((): SlideCommentMarks | null => {
    if (view === null) return null;
    const activePlace = activeCommentId === null ? undefined : anchors.get(activeCommentId);
    return {
      pins: view.allOpen.flatMap((group) =>
        group.threads.flatMap((thread) =>
          thread.anchor === null || thread.pinNumber === null
            ? []
            : [{ commentId: thread.comment.id, place: thread.anchor, pinNumber: thread.pinNumber }],
        ),
      ),
      active:
        activeCommentId === null || activePlace === undefined
          ? null
          : { commentId: activeCommentId, place: activePlace },
      onSelect: (commentId) => sideFocus(commentId),
    };
  }, [view, activeCommentId, anchors, sideFocus]);

  // An Inbox comment: shown once the comments have loaded, then the request is dropped.
  const handled = useRef<number | null>(null);
  const loading = controller.loading;
  useEffect(() => {
    if (focus === null || handled.current === focus.request) return;
    if (refusesFocus) {
      handled.current = focus.request;
      clearFocus(focus.request);
      return;
    }
    if (!enabled || loading) return;
    handled.current = focus.request;
    const anchor = anchors.get(focus.commentId);
    // A comment no longer on a slide is listed with the whole deck's.
    sideFocus(focus.commentId, anchor === undefined ? "all" : "scope");
    if (anchor !== undefined) goToSlide(anchor.slideId);
    clearFocus(focus.request);
  }, [focus, refusesFocus, enabled, loading, anchors, sideFocus, goToSlide, clearFocus]);

  const you = useMemo(
    () => ({ userId, name: people.find((person) => person.isYou)?.name ?? "You" }),
    [userId, people],
  );
  const createComment = controller.createComment;
  const create = useCallback(
    (input: Parameters<StudioSlidesComments["create"]>[0]) =>
      createComment(
        {
          body: input.body,
          quote: input.quote,
          // A target no longer in the copy puts the comment on the deck as a whole.
          anchor: ydoc === null ? null : buildSlideCommentAnchor(ydoc, input.target),
          mentionedUserIds: input.mentionedUserIds,
        },
        (made) => sideFocus(made.id),
      ),
    [createComment, ydoc, sideFocus],
  );

  if (view === null || marks === null) return undefined;
  return {
    open: side.open,
    onOpenChange: side.setOpen,
    openCount: view.counts.open,
    panel: (
      <DeckCommentsPanel
        deck={deck}
        view={view}
        mode={side.mode}
        onModeChange={side.setMode}
        comments={controller}
        people={people}
        activeCommentId={activeCommentId}
        onSelectComment={selectThread}
        focusRequest={side.focusRequest}
      />
    ),
    marks,
    onSlideShown: setShownSlideId,
    you,
    people,
    create,
  };
}

/**
 * The slide a search hit found. A deck opens from this computer's copy
 * before the room's arrives, and that copy may not have the hit's text
 * yet: the editor opens at the slide the copy has (`initialSlideId`),
 * and once the deck has synced the hit is looked for again in the latest
 * copy (`targetSlideId`), once. The editor moves there only if the
 * person has not moved between slides meanwhile.
 */
function useSearchHitSlide(
  store: DocSessionStore,
  spaceDeck: SpaceDeck,
  searchExcerpt: string | null,
): { readonly initialSlideId: string | undefined; readonly targetSlideId: string | undefined } {
  const synced = useDocSessionValue(store, (snapshot) => snapshot.state?.synced === true);
  const [initialSlideId] = useState(() =>
    searchExcerpt === null ? undefined : slideOfSearchExcerpt(spaceDeck.deck(), searchExcerpt),
  );
  // `undefined` until the deck has synced, then the latest copy's answer.
  const [settled, setSettled] = useState<{ readonly slideId: string | undefined } | undefined>(
    () => (searchExcerpt === null || synced ? { slideId: initialSlideId } : undefined),
  );
  if (settled === undefined && synced && searchExcerpt !== null) {
    setSettled({ slideId: slideOfSearchExcerpt(spaceDeck.deck(), searchExcerpt) });
  }
  return { initialSlideId, targetSlideId: settled?.slideId };
}

/** A value read later than it was given, such as the deck's name at an export. */
interface LatestValue<A> {
  readonly get: () => A;
  readonly set: (next: A) => void;
}

const latestValue = <A,>(initial: A): LatestValue<A> => {
  let now = initial;
  return {
    get: (): A => now,
    set: (next: A) => {
      now = next;
    },
  };
};

/** A Space deck has no charts outside its slides. */
const noCharts: ReadonlyArray<never> = [];

/**
 * The header outside the editor (loading, failed, no slides, gone): the
 * same kind, name and Space as the editor's (C22: no last edit), and the
 * save word.
 */
function DeckHeaderBar({
  frame,
  docs,
  docId,
  actions,
}: {
  frame: DocumentFrameState;
  docs: DocsController;
  docId: string;
  /** The header's actions (`DeckHeaderActions`): History, Share or Move to a Space, the ⋯. */
  actions: ReactNode;
}) {
  return (
    <header className="flex h-[52px] shrink-0 items-center gap-2.5 border-b border-border px-3.5">
      <DeckTitle frame={frame} docs={docs} docId={docId} edited={false} />
      <DeckSyncWord store={frame.store} />
      {actions}
    </header>
  );
}

const normalTitle = (title: string) => title.replace(/\s+/g, " ").trim();

/**
 * The kind tile, the deck's name and under it its status line (B7, C19).
 * Who may rename it clicks the name: Enter or leaving the box saves it,
 * only when changed, Escape puts it back. A saved name shows until the list has it, or the save fails.
 */
function DeckTitle({
  frame,
  docs,
  docId,
  edited,
}: {
  frame: DocumentFrameState;
  docs: DocsController;
  docId: string;
  /** Whether the line says when the deck was last edited (the editor's, B7). */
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
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2.5">
      <KindTile kind="slides" size="header" />
      <div className="flex min-w-0 flex-1 flex-col">
        {draft !== null && canRename ? (
          <input
            aria-label="Deck name"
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
        <DeckStatusLine
          store={frame.store}
          doc={edited ? doc : undefined}
          spaceName={frame.space?.name ?? null}
          isPrivate={isPrivateDeck(doc)}
        />
      </div>
    </div>
  );
}

/** Whether the list has the deck outside any Space: its owner's alone (A7). */
const isPrivateDeck = (doc: DocEncoded | undefined) => doc !== undefined && spaceIdOf(doc) === null;

/**
 * The deck's status line (B7, C19): its Space (or, private, "Private to
 * you", A7), then while offline (or
 * coming back) after the room's copy arrived, in clay, how many edits
 * wait on this computer; otherwise when it was last edited.
 */
function DeckStatusLine({
  store,
  doc,
  spaceName,
  isPrivate,
}: {
  store: DocSessionStore;
  /** The doc whose last edit to say, if any. */
  doc: DocEncoded | undefined;
  spaceName: string | null;
  /** Outside any Space: said where a Space deck says its Space. */
  isPrivate: boolean;
}) {
  const now = useNow(60_000);
  const waiting = useDocSessionValue(store, deckWaitingOf, shallowEqual);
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
        ? deckReconnectingLineOf(waiting.count)
        : deckOfflineLineOf(waiting.count);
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
const deckWaitingOf = (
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
export const deckOfflineLineOf = (unsentCount: number): string =>
  unsentCount === 0
    ? "Offline"
    : unsentCount === 1
      ? "Offline · 1 edit will save when you reconnect"
      : `Offline · ${unsentCount} edits will save when you reconnect`;

/** What the status line says while reconnecting, by how many edits wait to save (board C19b). */
export const deckReconnectingLineOf = (unsentCount: number): string =>
  unsentCount === 0
    ? "Reconnecting…"
    : unsentCount === 1
      ? "Reconnecting… · 1 edit waiting to save"
      : `Reconnecting… · ${unsentCount} edits waiting to save`;

/**
 * The save word, silent once saved (B7, as Docs'): never "Offline" while
 * the status line says so with its count.
 */
function DeckSyncWord({ store }: { store: DocSessionStore }) {
  const word = useDocSessionValue(store, (snapshot) =>
    deckWaitingOf(snapshot) === null ? syncWordOf(snapshot.state) : null,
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
 * The deck's banners under its header: its own bars across the editor
 * (`DeckBars`: a rescue, the size limit), else the document's own
 * (`DocBanners`: a problem, a newer format), then a newer format named
 * only in the copy (read-only).
 */
function DeckBanners({
  frame,
  docs,
  docId,
  spaceDeck,
}: {
  frame: DocumentFrameState;
  docs: DocsController;
  docId: string;
  spaceDeck: SpaceDeck;
}) {
  const ownBar = useDocSessionValue(frame.store, (snapshot) => deckBarOf(snapshot) !== null);
  const title = frame.title;
  return (
    <>
      <DeckBars
        store={frame.store}
        onSaveCopy={() => docs.saveUnsentCopy(docId, title)}
        onDiscard={() => docs.discardUnsent(docId)}
      />
      <SavedCopyNotice docId={docId} />
      <div className="px-4 empty:hidden [&>*]:mt-3 [&>*]:mb-0">
        {ownBar ? null : frame.banners}
        <NewerDeckFormat store={frame.store} spaceDeck={spaceDeck} />
      </div>
    </>
  );
}

/** A newer format the copy names while the session does not (its banner says so then). */
function NewerDeckFormat({ store, spaceDeck }: { store: DocSessionStore; spaceDeck: SpaceDeck }) {
  const sessionSays = useDocSessionValue(store, (snapshot) => snapshot.state?.unsupportedFormat);
  const newer = useSyncExternalStore(spaceDeck.subscribe, spaceDeck.unsupportedFormat);
  if (!newer || sessionSays === true) return null;
  return (
    <p
      role="status"
      className="rounded-md border border-border bg-muted/50 px-4 py-3 text-[13px]/5"
    >
      {docBannerWords("slides").unsupported}
    </p>
  );
}

/**
 * Loading (C22a): the editor's frame at once, grey shapes where the
 * thumbnails and the slide will be, and one quiet line.
 */
function DeckLoading({ title }: { title: string }) {
  return (
    <div role="status" aria-label={`Opening ${title}…`} className="flex min-h-0 flex-1 bg-muted">
      <div className="flex w-[184px] shrink-0 flex-col gap-3 border-r border-border bg-sidebar py-3.5 pr-3 pl-[30px]">
        <span className="h-20 w-[142px] rounded-[4px] bg-border" />
        <span className="h-20 w-[142px] rounded-[4px] bg-muted" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col items-center gap-3.5 px-8 pt-7">
        <div className="flex aspect-video w-full max-w-[800px] flex-col gap-3 bg-background/70 px-10 py-[34px]">
          <span className="h-2.5 w-[90px] rounded-[3px] bg-muted" />
          <span className="h-7 w-[420px] max-w-full rounded-[4px] bg-muted" />
        </div>
        <p className="text-[13px]/[18px] text-muted-foreground">Opening {title}…</p>
      </div>
    </div>
  );
}

/**
 * Failed to load (C22b), in "deck" words: why opening failed, or offline
 * with no copy here; Try again, and back to its Space.
 */
function DeckFailed({
  error,
  spaceName,
  onTryAgain,
  onBackToSpace,
}: {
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
        This deck couldn't be opened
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

const noUndo = () => false;
const noSubscribe = () => () => undefined;

/** Whether keys pressed in `target` are its own to type with, such as the name's box. */
const isTypingTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement);

/**
 * A deck with no slide left (people deleted the last ones at once): an
 * editor can put one back, a title slide, which opens in the editor, or
 * undo their own deletion (Undo, ⌘Z), which brings back their slide.
 */
function NoSlides({
  spaceDeck,
  session,
  canEdit,
  canEditNow,
  keysResting,
  banners,
}: {
  spaceDeck: SpaceDeck;
  session: ReturnType<typeof useSpaceSlidesSession>;
  canEdit: boolean;
  /** Read at each click: a role lost before the re-render never writes into the copy. */
  canEditNow: () => boolean;
  /** ⌘Z does nothing here, such as while an older version shows in this page's place. */
  keysResting: boolean;
  banners: ReactNode;
}) {
  const canUndo = useSyncExternalStore(
    session?.subscribe ?? noSubscribe,
    session === null ? noUndo : () => session.getSnapshot().canUndo,
  );
  useEffect(() => {
    // A viewer's or commenter's ⌘Z stays the window's own.
    if (session === null || !canEdit || keysResting) return undefined;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || isTypingTarget(event.target)) return;
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "z") return;
      event.preventDefault();
      if (event.shiftKey) {
        session.redo();
      } else {
        session.undo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [session, canEdit, keysResting]);
  return (
    <div className="flex flex-1 flex-col items-start gap-3 px-6 pt-6">
      {banners}
      <p className="text-sm/5 text-muted-foreground">This deck has no slides.</p>
      {canEdit ? (
        <div className="flex gap-2">
          <Button
            onClick={() => {
              if (canEditNow()) spaceDeck.addInitialSlide();
            }}
          >
            Add slide
          </Button>
          {canUndo && session !== null ? (
            <Button variant="outline" onClick={() => session.undo()}>
              Undo
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

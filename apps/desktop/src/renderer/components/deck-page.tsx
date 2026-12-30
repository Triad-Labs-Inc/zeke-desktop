import { docAgentChangedSlides, docAgentSlideToShow } from "@zeke/shared/docAgentPlaces";
import { docImageUrl } from "@zeke/shared/docImageRules";
import {
  collectReferencedSlideAssetIds,
  type StudioSlideResolvedAsset,
  type StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import {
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
import type { DocEncoded } from "../../docsIpc.ts";
import type { AnchoredCommentsMode } from "../lib/anchoredComments.ts";
import {
  buildSlideCommentAnchor,
  deckCommentsView,
  type SlideCommentSelection,
} from "../lib/deckComments.ts";
import { docCapabilitiesOf } from "../lib/docCapabilities.ts";
import { slideOfPerson } from "../lib/deckPresence.ts";
import { docTitleOf, spaceIdOf } from "../lib/docsSidebar.ts";
import { slideOfSearchExcerpt, takeDeckSearchHit } from "../lib/deckSearchHit.ts";
import type { DocShareSources, SharePerson } from "../lib/docShare.ts";
import { type LatestValue, latestValue } from "../lib/latestValue.ts";
import { takeSlidePlace } from "../lib/documentPlace.ts";
import { deckPageViewOf, type SpaceDeck } from "../lib/spaceDeck.ts";
import { makeSpaceDeckOutput } from "../lib/spaceDeckOutput.ts";
import {
  type AnchoredCommentsSide,
  commentPlacesSettledOf,
  useAnchoredCommentsSide,
} from "../lib/useAnchoredCommentsSide.ts";
import { type DocCommentsController, useDocComments } from "../lib/useDocComments.ts";
import { useDeckCommentAnchors } from "../lib/useDeckCommentAnchors.ts";
import type { DocsController } from "../lib/useDocs.ts";
import {
  type DocSessionSnapshot,
  type DocSessionStore,
  useDocSessionValue,
} from "../lib/useDocSession.ts";
import { useSessionDeckPresence } from "../lib/useDeckPresence.ts";
import { useNarrowEditor, useReadOnlySlidesWindow } from "../lib/useNarrowWindow.ts";
import { useDocVersions } from "../lib/useDocVersions.ts";
import { useSpaceDeck, useSpaceSlidesSession } from "../lib/useSpaceDeck.ts";
import { useDeckPrivateCopy } from "../lib/useDeckPrivateCopy.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { docBannerWords } from "./doc-banners.tsx";
import {
  DeckBars,
  deckBarOf,
  DeckGone,
  deckToolbarDimmedOf,
  SavedCopyNotice,
} from "./deck-banners.tsx";
import { DeckCommentsPanel } from "./deck-comments-panel.tsx";
import {
  type DeckCommentsButtonState,
  DeckHeaderActions,
  DeckMenuItems,
} from "./deck-page-actions.tsx";
import { DeckVersionPreview } from "./deck-version-preview.tsx";
import { type DocDialogRequest, DocDialogs } from "./doc-dialogs.tsx";
import { DocHistoryPanel } from "./doc-history-panel.tsx";
import { EditorPresence, type PresencePick } from "./doc-presence.tsx";
import { PrivateCopyNotice } from "./private-copy-notice.tsx";
import { DocsSidebarToggle } from "./docs-sidebar-toggle.tsx";
import { useEditorAgentBar } from "./document-agent-bar.tsx";
import {
  DocumentFailed,
  DocumentSyncWord,
  DocumentTitle,
  isOutsideSpaces,
} from "./document-header.tsx";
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
  // The slide of the whiteboard's card that opened it, likewise.
  const [cardSlideId] = useState(() => takeSlidePlace(props.docId));
  return (
    <OpenDeckPage
      key={attempt}
      {...props}
      searchExcerpt={searchExcerpt}
      cardSlideId={cardSlideId}
      onReopen={reopen}
    />
  );
}

function OpenDeckPage({
  entry,
  docs,
  docId,
  notices,
  shareSources,
  searchExcerpt,
  cardSlideId,
  onReopen,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  notices: ReactNode;
  shareSources: DocShareSources;
  searchExcerpt: string | null;
  cardSlideId: string | undefined;
  onReopen: () => void;
}) {
  // Offline is said in the header's status line, with its count (`DeckStatusLine`).
  const frame = useDocumentFrame(entry, docs, docId, { kind: "slides" });
  const ydoc = useDocSessionValue(frame.store, (snapshot) => snapshot.ydoc);
  const spaceDeck = useSpaceDeck(ydoc);
  // The slide shown, kept across a new copy (refused edits dropped), so the editor reopens there.
  const slideShown = useMemo(() => latestValue<string | undefined>(undefined), []);
  const title = docTitleOf(frame.title);
  const comments = useDeckComments({ entry, docs, docId, frame, ydoc });
  const history = useDeckHistory({
    entry,
    docs,
    docId,
    frame,
    commentsOpen: comments.side.open,
    closeComments: comments.side.close,
  });
  // One dialog for the header's buttons and either ⋯ (Move, Move to Personal, Delete).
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
        cardSlideId={cardSlideId}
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
              onHistory={history.toggle}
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
  cardSlideId,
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
  cardSlideId: string | undefined;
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
          cardSlideId={cardSlideId}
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
          <DocumentFailed
            kind="slides"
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
  cardSlideId,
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
  cardSlideId: string | undefined;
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
  const initialSlideId = shownBefore ?? cardSlideId ?? searchHit.initialSlideId;
  // A copy kept here may not have the slide yet: the editor goes there once it does.
  const targetSlideId =
    shownBefore === undefined ? (cardSlideId ?? searchHit.targetSlideId) : undefined;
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
  const editorComments = useDeckEditorComments({ comments, deck, people, userId, goToSlide });
  const agents = useDeckAgents({ place, frame, spaceDeck, slideShown, goToSlide });
  return (
    <StudioSlidesEditor
      session={session}
      title={title}
      charts={noCharts}
      resolvedAssets={resolvedAssets}
      output={output}
      busy={false}
      headerLead={
        <>
          <DocsSidebarToggle />
          <DocumentTitle frame={frame} docs={docs} docId={docId} edited />
        </>
      }
      headerTrail={
        <>
          {/* A private deck is its owner's alone: no faces (A7). */}
          {isOutsideSpaces(frame.doc) ? null : (
            <EditorPresence store={frame.store} userId={userId} fadeWhileAway pick={pickFace} />
          )}
          <DocumentSyncWord store={frame.store} />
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
          {history.cover === undefined ? agents.bar : null}
          {notices === null ? null : <div className="px-4 pt-2 empty:hidden">{notices}</div>}
          <DeckBanners frame={frame} docs={docs} docId={docId} spaceDeck={spaceDeck} />
        </>
      }
      {...(initialSlideId === undefined ? {} : { initialSlideId })}
      {...(targetSlideId === undefined ? {} : { targetSlideId })}
      {...(jumpToSlide === undefined ? {} : { jumpToSlide })}
      followSlideById
      changes={agents.changes}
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

const focusSlideCanvas = () =>
  document.querySelector<HTMLElement>('[aria-roledescription="slide canvas"]')?.focus();

/** What agents changed in a Space's deck: the bar under its header, and what it marks. */
function useDeckAgents({
  place,
  frame,
  spaceDeck,
  slideShown,
  goToSlide,
}: {
  place: { readonly accountId: string; readonly workspaceId: string; readonly docId: string };
  frame: DocumentFrameState;
  spaceDeck: SpaceDeck;
  slideShown: LatestValue<string | undefined>;
  goToSlide: (slideId: string) => void;
}) {
  const shown = useRef(docAgentChangedSlides([]));
  const goToChange = useCallback(() => {
    const order = spaceDeck.deck().slides.map(({ id }) => id);
    const slideId = docAgentSlideToShow(shown.current, order, slideShown.get());
    if (slideId !== null) goToSlide(slideId);
  }, [spaceDeck, slideShown, goToSlide]);
  const { bar, marks } = useEditorAgentBar({
    ...place,
    frame,
    onShow: goToChange,
    onLeave: focusSlideCanvas,
  });
  const changes = useMemo(() => docAgentChangedSlides(marks), [marks]);
  useEffect(() => {
    shown.current = changes;
  });
  return { bar, changes };
}

/** A Space deck's comments in its page (`useDeckComments`), for the editor and its header. */
interface DeckComments {
  /** Whether the person may comment on this deck now: a Space deck, never a viewer. */
  readonly enabled: boolean;
  readonly controller: DocCommentsController;
  /** Where each comment stands now in the window's copy, by comment id. */
  readonly anchors: ReadonlyMap<string, DeckCommentAnchorPlace>;
  readonly side: AnchoredCommentsSide;
  /**
   * The anchor a new comment on `target` asks for, read from the window's
   * copy as the comment's box opens, so edits made while it is written
   * never move it; `null` when the target is not in the copy (the comment
   * then goes on the deck as a whole).
   */
  readonly anchorOf: StudioSlidesComments["anchorOf"];
}

/**
 * The deck's comments, for someone who may comment on a deck in a Space.
 * A viewer, and a deck the list does not yet have in a Space (a private
 * one, or one still loading), read nothing: `isOutsideSpaces` is false
 * while the list loads, so the Space is asked for instead. An Inbox
 * comment opens the comments at it, listed with the whole deck's when it
 * is no longer on a slide; a viewer or a private deck only drops it.
 */
function useDeckComments({
  entry,
  docs,
  docId,
  frame,
  ydoc,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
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
  const role = useDocSessionValue(frame.store, (snapshot) => snapshot.state?.role ?? null);
  const controller = useDocComments({
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
    docId,
    canComment: enabled,
  });
  const anchors = useDeckCommentAnchors(ydoc, enabled);
  const placesSettled = useDocSessionValue(frame.store, (snapshot) =>
    commentPlacesSettledOf(snapshot.state),
  );
  const focus = docs.commentFocus?.docId === docId ? docs.commentFocus : null;
  // This computer's copy may not have an Inbox comment's place yet: it waits for the room's.
  const placeWaits = focus !== null && !placesSettled && !anchors.has(focus.commentId);
  // In a narrow window they are a drawer over the slide (F31a), shut until asked for, as Format's is.
  const narrowWindow = useNarrowEditor();
  const side = useAnchoredCommentsSide({
    canComment: enabled,
    // A commenter's comments are their whole right panel (C18).
    opensAtFirst: role === "comment" && !narrowWindow,
    focus,
    refusesFocus: role === "view" || isOutsideSpaces(doc),
    loading: controller.loading || placeWaits,
    modeOf: (commentId): AnchoredCommentsMode => (anchors.has(commentId) ? "scope" : "all"),
    clearFocus: docs.clearCommentFocus,
  });
  const anchorOf = useCallback(
    (target: SlideCommentSelection) =>
      ydoc === null ? null : buildSlideCommentAnchor(ydoc, target),
    [ydoc],
  );
  return { enabled, controller, anchors, side, anchorOf };
}

/**
 * The editor's comments (`StudioSlidesComments`), or `undefined` for who
 * may not comment: the deck's threads placed once (`deckCommentsView`)
 * for the header's count, the panel and the pins. A thread picked on
 * another slide brings its slide, as does an Inbox comment. Once a new
 * comment is made, the comments open at it.
 */
function useDeckEditorComments({
  comments,
  deck,
  people,
  userId,
  goToSlide,
}: {
  comments: DeckComments;
  deck: StudioSlidesDeck;
  people: ReadonlyArray<SharePerson>;
  /** The person writing: this window's account. */
  userId: string;
  goToSlide: (slideId: string) => void;
}): StudioSlidesComments | undefined {
  const { enabled, controller, anchors, side, anchorOf } = comments;
  // The slide the editor shows, as it last said (`onSlideShown`).
  const [shownSlideId, setShownSlideId] = useState<string | null>(null);
  const view = useMemo(
    () => (enabled ? deckCommentsView(controller.comments, anchors, deck, shownSlideId) : null),
    [enabled, controller.comments, anchors, deck, shownSlideId],
  );
  // A move to another slide drops an Inbox comment still waiting, so it never pulls the person back.
  const dropFocus = side.dropFocus;
  const lastShownSlideId = useRef<string | null>(null);
  const onSlideShown = useCallback(
    (slideId: string | null) => {
      const last = lastShownSlideId.current;
      lastShownSlideId.current = slideId;
      if (last !== null && slideId !== last) dropFocus();
      setShownSlideId(slideId);
    },
    [dropFocus],
  );
  const activeCommentId = side.activeCommentId;
  const focusThread = side.focusThread;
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
      onSelect: (commentId) => focusThread(commentId),
    };
  }, [view, activeCommentId, anchors, focusThread]);

  // An Inbox comment's slide, brought once the editor shows (its slide
  // changes only after the editor has mounted).
  const { reveal, revealed } = side;
  useEffect(() => {
    if (reveal === null) return;
    const anchor = anchors.get(reveal.commentId);
    if (anchor !== undefined) goToSlide(anchor.slideId);
    revealed(reveal.request);
  }, [reveal, revealed, anchors, goToSlide]);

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
          anchor: input.anchor,
          mentionedUserIds: input.mentionedUserIds,
        },
        (made) => focusThread(made.id),
      ),
    [createComment, focusThread],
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
    onSlideShown,
    you,
    people,
    newCommentDraft: controller.drafts.newComment,
    anchorOf,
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
    <header className="flex h-[52px] shrink-0 items-center gap-2.5 border-b border-pane-border px-3.5">
      <DocsSidebarToggle />
      <DocumentTitle frame={frame} docs={docs} docId={docId} edited={false} />
      <DocumentSyncWord store={frame.store} />
      {actions}
    </header>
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
    <p role="status" className="rounded-md border border-border bg-muted/50 px-4 py-3 text-detail">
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
        <p className="text-detail text-muted-foreground">Opening {title}…</p>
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
 * Under 760 px the deck is read-only, as the editor is, and asks for a
 * wider window instead.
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
  const narrowReadOnly = useReadOnlySlidesWindow();
  const editable = canEdit && !narrowReadOnly;
  useEffect(() => {
    // A viewer's or commenter's ⌘Z stays the window's own.
    if (session === null || !editable || keysResting) return undefined;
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
  }, [session, editable, keysResting]);
  return (
    <div className="flex flex-1 flex-col items-start gap-3 px-6 pt-6">
      {banners}
      <p className="text-sm text-muted-foreground">This deck has no slides.</p>
      {canEdit && narrowReadOnly ? (
        <p className="text-sm text-muted-foreground">Widen the window to edit this deck.</p>
      ) : null}
      {editable ? (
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

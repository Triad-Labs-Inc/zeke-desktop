import type { DocAgentChangedSlides } from "@zeke/shared/docAgentPlaces";
import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import type { DocSlidesCursor } from "@zeke/shared/docSyncProtocol";
import { studioSlidesDrawnCharts } from "@zeke/shared/studioSlidesCharts";
import { elementsBottomUp } from "@zeke/shared/studioSlidesGeometry";
import { isOneGroup, withWholeGroups } from "@zeke/shared/studioSlidesGroups";
import { truncateDocCommentQuote } from "@zeke/shared/docRules";
import {
  checkStudioSlideOverflow,
  type StudioSlide,
  type StudioSlideElement,
  type StudioSlideLayoutId,
  type StudioSlideResolvedAsset,
} from "@zeke/shared/studioSlides";
import {
  fallbackStudioSlideLayout,
  missingStudioSlideLayoutRoles,
  studioSlideLayoutNames,
} from "@zeke/shared/studioSlidesLayouts";
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  EllipsisIcon,
  LockIcon,
  PanelRightIcon,
  PresentationIcon,
  Redo2Icon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  memo,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CommentDraft } from "../../lib/commentDrafts.ts";
import type { SlideCommentRequestAnchor, SlideCommentSelection } from "../../lib/deckComments.ts";
import { type DeckCollaborator, deckPlaceOf, peopleBySlide } from "../../lib/deckPresence.ts";
import type { SharePerson } from "../../lib/docShare.ts";
import { isEditableTarget } from "../../lib/editableTarget.ts";
import { useAfterMenuClose } from "../../lib/useAfterMenuClose.ts";
import type { SlidesOutput } from "../../lib/slidesOutput.ts";
import {
  type SlidesSession,
  type SlidesSessionProblem,
  useSlidesSession,
} from "../../lib/slidesSession.ts";
import { type CurrentSlide, currentSlideAt, followCurrentSlide } from "../../lib/slidesCurrent.ts";
import { useLeaveAfterSave } from "../../lib/useLeaveAfterSave.ts";
import { useNarrowEditor, useReadOnlySlidesWindow } from "../../lib/useNarrowWindow.ts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog.tsx";
import { DownloadItems } from "../download-menu.tsx";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { Toolbar, ToolbarButton, ToolbarSeparator } from "../ui/toolbar.tsx";
import { StudioConflictBanner, StudioErrorBanner } from "./studio-document-banners.tsx";
import { StudioSlidesNotes } from "./studio-slides-notes.tsx";
import { StudioSlidesPresentation } from "./studio-slides-present.tsx";
import { presentKeyStart, SlidesPresentMenu } from "./studio-slides-present-menu.tsx";
import { useSlidesPresenting } from "./studio-slides-presenting.ts";
import { SlidesExportToast, useSlidesExport } from "./studio-slides-export.tsx";
import { StudioSlidesRail } from "./studio-slides-rail.tsx";
import { StudioSlidesFilmstrip } from "./studio-slides-filmstrip.tsx";
import { SlidesNarrowReadOnlyBar } from "./studio-slides-narrow-bar.tsx";
import { SlidesChartDataOverlay, useChartDataGrid } from "./studio-slides-chart-overlay.tsx";
import {
  SlidesCommentsPanel,
  type SlidesPanelTab,
  StudioSlidesFormatPanel,
} from "./studio-slides-format-panel.tsx";
import type { SlideCommentMarks } from "./studio-slides-comment-pins.tsx";
import {
  isCommentKey,
  type SlideCommentAction,
  type SlideCommentDraft,
  SlideCommentDraftBox,
} from "./studio-slides-comment-draft.tsx";
import type { CommentAuthor } from "../comment-thread.tsx";
import { SlideLayoutMenu } from "./studio-slides-layouts.tsx";
import { SlideThemeMenu } from "./studio-slides-theme-menu.tsx";
import {
  isNewSlideKey,
  slideInsertForKey,
  StudioSlidesInsertTools,
} from "./studio-slides-insert.tsx";
import {
  pictureFiles,
  slideImageAccept,
  useSlideInsertActions,
} from "./studio-slides-insert-actions.ts";
import {
  alignCommand,
  alignments,
  alignTarget,
  arrangeCommand,
  arrangements,
  arrangeShortcut,
  canDistribute,
  canGroup,
  canUngroup,
  distributeCommand,
  groupCommand,
  ungroupCommand,
  distributions,
} from "./studio-slides-object-actions.ts";
import {
  type SlideBoxTextRange,
  type SlideTextEditing,
  type SlidesZoom,
  StudioSlidesStage,
} from "./studio-slides-stage.tsx";
import { liveSlideTableCell, type SlideTableCellEditing } from "./studio-slides-table-editor.tsx";
import { StudioSlidesTextToolbar } from "./studio-slides-text-toolbar.tsx";
import { useSlideTextTools } from "./studio-slides-text-tools.ts";

/** One item of the editor's ⋯ menu; items in one group sit between separators. */
export interface SlidesEditorMenuItem {
  readonly label: string;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  /** Closes this editor, such as opening another version; asked first if a change cannot save. */
  readonly leavesEditor?: boolean;
}

export interface SlidesEditorMenuGroup {
  readonly label?: string;
  readonly items: ReadonlyArray<SlidesEditorMenuItem>;
}

export interface StudioSlidesEditorProps {
  readonly session: SlidesSession;
  readonly title: string;
  /** Under the title, such as "Studio · Only you"; unused with `headerLead`. */
  readonly subtitle?: ReactNode;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
  /** Presenter view and export, which the host supplies like the session. */
  readonly output: SlidesOutput;
  /** The host is busy with an action, such as a download: Download waits. */
  readonly busy: boolean;
  /** More of the host's own actions for the ⋯ menu, after Download. */
  readonly menuGroups?: ReadonlyArray<SlidesEditorMenuGroup>;
  /**
   * More of the host's own items at the ⋯ menu's end, such as a Space
   * deck's Move and Delete. `then` runs what an item chose once the menu
   * has closed, so a dialog it opens takes the focus.
   */
  readonly moreMenu?: (then: (run: () => void) => void) => ReactNode;
  /** Shown in place of the slides, such as a PDF copy of the deck. */
  readonly alternateView?: ReactNode;
  readonly onClose?: () => void;
  /**
   * The header's left part, replacing the kind, `title` and `subtitle`
   * there (`title` still names the deck elsewhere), such as a Space
   * deck's own (name to rename, its Space).
   */
  readonly headerLead?: ReactNode;
  /** More of the host's own at the header's right, before Present, such as its save word. */
  readonly headerTrail?: ReactNode;
  /** Right under the header, such as the host's banners. */
  readonly belowHeader?: ReactNode;
  /** Leaves the header out: a deck shown under another editor's header, such as an older version. */
  readonly hideHeader?: boolean;
  /**
   * Shown in place of the toolbar and the slides, which stay mounted but
   * hidden (their slide, selection and undo kept), such as an older
   * version of the deck. While it shows, the editor's own keys rest.
   */
  readonly cover?: ReactNode;
  /** At the right of everything under the header, such as the History panel. */
  readonly sidePanel?: ReactNode;
  /** The slide shown first, by id: the first slide when it is not in the deck. */
  readonly initialSlideId?: string;
  /**
   * A slide to move to once the deck holds it, after `initialSlideId`
   * (such as a search hit's, found again in a copy that arrived later).
   * Each new id moves there only while the person has not moved between
   * slides since the editor opened.
   */
  readonly targetSlideId?: string;
  /**
   * A slide to move to now, as if the person chose it: each new `serial`
   * moves there once (such as a collaborator's face clicked in a Space
   * deck's header).
   */
  readonly jumpToSlide?: { readonly slideId: string; readonly serial: number };
  /**
   * Keeps the current slide by its id rather than its place, so slides
   * others add, delete or move never change it; when it is deleted, the
   * one after it (or the last) shows. Studio keeps it by place.
   */
  readonly followSlideById?: boolean;
  /**
   * The others in a shared deck and where this window's place goes; none
   * in Studio. The others show on the slides they are on and on the
   * current slide; this window's slide, selection and caret go to
   * `onPlace` as they change (`null` once the editor is gone).
   */
  readonly presence?: StudioSlidesPresence;
  /**
   * Whether objects can be selected on the slide: a Space deck's viewer
   * selects nothing (C17). Selecting never edits; `canEdit` says that.
   */
  readonly selectable?: boolean;
  /** Whether the Format panel shows: not for a Space deck's viewer or commenter (C17, C18). */
  readonly formatPanel?: boolean;
  /**
   * What shows in the toolbar's place: the toolbar itself (`slot.toolbar`)
   * by default; a Space deck dims it, or puts a role's line there with
   * the zoom (`slot.zoom`, `null` in a narrow pane, whose ⋯ has it).
   */
  readonly renderToolbar?: (slot: SlidesToolbarSlot) => ReactNode;
  /**
   * A Space deck's comments, for who may comment (boards B13, C18); none
   * in Studio, an older version, a private deck, or for a viewer. An
   * editor gets a Comments tab after Format and Slide; with no Format
   * panel (a commenter) the comments are the whole right panel.
   */
  readonly comments?: StudioSlidesComments;
  /** What an agent changed in a Space's deck, while someone looks at it: marked in the list and on the slide. */
  readonly changes?: DocAgentChangedSlides | undefined;
}

/** A Space deck's comments in the editor (`comments`): its tab or panel, and its pins. */
export interface StudioSlidesComments {
  /** Whether the comments show: the host's Comments button and the tab both set it. */
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Open threads in the whole deck, said beside the tab's name. */
  readonly openCount: number;
  /** The tab's content: the threads of the slide `onSlideShown` last named, or the deck's. */
  readonly panel: ReactNode;
  /** The pins, underlines and outline drawn over the slide being edited. */
  readonly marks: SlideCommentMarks;
  /** Told the slide shown each time it changes (`null` with no slide), so `panel` follows it. */
  readonly onSlideShown: (slideId: string | null) => void;
  /** Who writes a new comment, and the people `@` can name in it. */
  readonly you: CommentAuthor;
  readonly people: ReadonlyArray<SharePerson>;
  /** Where a new comment is written: kept until it is sent or cancelled. */
  readonly newCommentDraft: CommentDraft;
  /**
   * The anchor a new comment on `target` asks for, read as its box opens,
   * so what others edit while it is written never moves it; `null` when
   * the target is not in the deck (the comment goes on the deck as a whole).
   */
  readonly anchorOf: (target: SlideCommentSelection) => SlideCommentRequestAnchor | null;
  /**
   * Makes a new comment at `anchor` (from `anchorOf`), quoting `quote`:
   * answers `null` once made (the host then shows it in the comments),
   * else one calm sentence.
   */
  readonly create: (input: {
    readonly anchor: SlideCommentRequestAnchor | null;
    readonly quote: string;
    readonly body: string;
    readonly mentionedUserIds: ReadonlyArray<string>;
  }) => Promise<string | null>;
}

/** What `renderToolbar` gets: the toolbar row, and the zoom menu on its own. */
export interface SlidesToolbarSlot {
  readonly toolbar: ReactNode;
  /** The toolbar shown but out of reach, all but its zoom. */
  readonly dimmedToolbar: ReactNode;
  readonly zoom: ReactNode;
  /** Starting a comment on what is selected, where comments may be written; else `null`. */
  readonly comment: SlideCommentAction | null;
}

/** A shared deck's people, for the editor (`presence`). */
export interface StudioSlidesPresence {
  readonly others: ReadonlyArray<DeckCollaborator>;
  readonly onPlace: (place: DocSlidesCursor | null) => void;
}

/**
 * Below this pane width (a narrow Studio pane) the rail shows small tiles
 * and the Format panel is a drawer. A window under 1,180 px goes further:
 * the slides become a filmstrip under the slide and the speaker notes open
 * over it from its Notes (F31a).
 */
const compactEditorWidth = 1_100;

/** In a narrow window, a pane at least this wide keeps the text tools in the toolbar (F31a). */
const roomyToolbarWidth = 700;

const newSlideId = (): string => `slide-${crypto.randomUUID()}`;

/**
 * The one object a comment on `selected` goes on: the object itself, or a
 * group's topmost member (an anchor names one object); `null` for nothing
 * or several unrelated objects.
 */
const commentedObjectOf = (
  selected: ReadonlyArray<StudioSlideElement>,
): StudioSlideElement | null => {
  if (selected.length === 1) return selected[0] ?? null;
  return isOneGroup(selected) ? (selected.at(-1) ?? null) : null;
};

/** Undo with ⌘Z, redo with ⇧⌘Z or ⌘Y; true when the key was one of them. */
const undoRedoKey = (
  session: SlidesSession,
  event: Pick<
    globalThis.KeyboardEvent,
    "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "preventDefault"
  >,
): boolean => {
  const mod = event.metaKey || event.ctrlKey;
  const key = event.key.toLowerCase();
  if (!mod || event.altKey || (key !== "z" && !(key === "y" && !event.shiftKey))) {
    return false;
  }
  event.preventDefault();
  if (key === "z" && !event.shiftKey) {
    session.undo();
  } else {
    session.redo();
  }
  return true;
};

/**
 * Marks a part of the editor whose fields are not the deck's (the header,
 * the comments): typing there, ⌘Z and the editor's other keys are the
 * field's own. The deck's own fields (a text box, a table cell, the notes,
 * the Format panel) still undo the deck.
 */
const outsideDeckKeys = { "data-slides-outside-keys": "" } as const;

const isOutsideDeckField = (target: EventTarget | null): boolean =>
  isEditableTarget(target) &&
  target instanceof Element &&
  target.closest("[data-slides-outside-keys]") !== null;

const sameIds = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((id, i) => id === b[i]);

/**
 * The Slides editor: a header, the toolbar, the slides down the left, the
 * current slide in the middle and its speaker notes below. It works only
 * through a `SlidesSession`, so the same editor serves Studio and a Space.
 */
export const StudioSlidesEditor = memo(function StudioSlidesEditor({
  session,
  title,
  subtitle = "",
  charts,
  resolvedAssets,
  output,
  busy,
  menuGroups = [],
  moreMenu,
  alternateView,
  onClose,
  headerLead,
  headerTrail,
  belowHeader,
  hideHeader = false,
  cover,
  sidePanel,
  initialSlideId,
  targetSlideId,
  jumpToSlide,
  followSlideById = false,
  presence,
  selectable = true,
  formatPanel: formatPanelOffered = true,
  renderToolbar,
  comments,
  changes,
}: StudioSlidesEditorProps) {
  const {
    deck,
    addedImages,
    pictureIds,
    canEdit: sessionCanEdit,
    canUndo,
    canRedo,
    saving,
    problem,
    notice: sessionNotice,
  } = useSlidesSession(session);
  // Below 760 px the deck shows read-only and asks for a wider window; what
  // was being edited is kept (#455). A role that cannot edit keeps its own line.
  const narrowReadOnly = useReadOnlySlidesWindow() && sessionCanEdit;
  const canEdit = sessionCanEdit && !narrowReadOnly;
  const formatPanel = formatPanelOffered && !narrowReadOnly;
  // The problem whose banner the person closed; a new problem shows again.
  const [closedProblem, setClosedProblem] = useState<SlidesSessionProblem | null>(null);
  const bannerProblem = problem !== null && problem !== closedProblem ? problem : null;
  // What a host's ⋯ item chose, once the menu has closed (`moreMenu`).
  const moreAfterMenu = useAfterMenuClose();
  const { leave, leaving, asking, confirmLeave, cancelLeave } = useLeaveAfterSave(
    session.whenSaved,
  );
  // The slide shown. With `followSlideById`, held by its id: another writer
  // adding, deleting or moving slides never changes it (`followCurrentSlide`);
  // otherwise by its place, as Studio always has.
  const [slideShown, setSlideShown] = useState<CurrentSlide>(() =>
    currentSlideAt(
      deck.slides,
      initialSlideId === undefined
        ? 0
        : Math.max(
            0,
            deck.slides.findIndex((slide) => slide.id === initialSlideId),
          ),
    ),
  );
  const followed = followSlideById ? followCurrentSlide(deck.slides, slideShown) : slideShown;
  if (followed !== slideShown) {
    setSlideShown(followed);
  }
  const currentIndex = followed.index;
  // Whether the person moved between slides themselves: then no `targetSlideId` moves them.
  const [personMoved, setPersonMoved] = useState(false);
  // Read against the deck as it is now, which an edit just made may be newer than this render's.
  const goToSlide = useCallback(
    (index: number) => {
      setPersonMoved(true);
      setSlideShown(currentSlideAt(session.getSnapshot().deck.slides, index));
    },
    [session],
  );
  const [shownTarget, setShownTarget] = useState(initialSlideId);
  if (!personMoved && targetSlideId !== undefined && targetSlideId !== shownTarget) {
    const index = deck.slides.findIndex((slide) => slide.id === targetSlideId);
    if (index >= 0) {
      setShownTarget(targetSlideId);
      setSlideShown({ slideId: targetSlideId, index });
    }
  }
  // Each new request (a face clicked in the host's header) moves to its slide, as the person's own move.
  const [shownJump, setShownJump] = useState(jumpToSlide?.serial);
  if (jumpToSlide !== undefined && jumpToSlide.serial !== shownJump) {
    setShownJump(jumpToSlide.serial);
    const index = deck.slides.findIndex((slide) => slide.id === jumpToSlide.slideId);
    if (index >= 0) {
      setPersonMoved(true);
      setSlideShown({ slideId: jumpToSlide.slideId, index });
    }
  }
  const [ownNotice, setNotice] = useState<string | null>(null);
  // The session's notice the person closed; a new one shows again.
  const [closedNotice, setClosedNotice] = useState<typeof sessionNotice>(null);
  const notice =
    ownNotice ?? (sessionNotice !== closedNotice ? (sessionNotice?.message ?? null) : null);
  // The pane's width (null until measured): a narrow pane or window folds the side columns.
  const [paneWidth, setPaneWidth] = useState<number | null>(null);
  const windowCompact = useNarrowEditor();
  const compact = windowCompact || (paneWidth !== null && paneWidth < compactEditorWidth);
  // A narrow window keeps the text tools in the toolbar while the pane has room (F31a).
  const toolbarText =
    !compact || (windowCompact && (paneWidth === null || paneWidth >= roomyToolbarWidth));
  const [notesOpen, setNotesOpen] = useState(false);
  const notesButtonRef = useRef<HTMLButtonElement | null>(null);
  const foldNotes = useCallback(() => {
    setNotesOpen(false);
    notesButtonRef.current?.focus();
  }, []);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const slideCount = deck.slides.length;
  const safeIndex = Math.max(0, Math.min(slideCount - 1, currentIndex));
  const currentSlide = deck.slides[safeIndex];
  const [zoom, setZoom] = useState<SlidesZoom>("fit");
  // In a narrow pane the Format panel opens over the slide only when asked,
  // and hides while nothing is selected, as during a box selection.
  const [formatOpen, setFormatOpen] = useState(false);
  const [panelTab, setPanelTab] = useState<Exclude<SlidesPanelTab, "comments">>("format");
  // Several objects align to their own bounds unless switched to the slide.
  const [alignToSlide, setAlignToSlide] = useState(false);
  // The objects chosen on the current slide; a new slide starts with none.
  // It may name objects no longer on the slide, so an object an undo brings
  // back comes back selected: read `selection`, never this.
  const [chosen, setChosen] = useState<ReadonlyArray<string>>([]);
  // Compared with the latest chosen ids, which two quick moves can outrun.
  const choose = useCallback((ids: ReadonlyArray<string>) => {
    setChosen((current) => (sameIds(current, ids) ? current : ids));
  }, []);
  const [selectionSlideId, setSelectionSlideId] = useState(currentSlide?.id);
  // The table cell being typed in; it ends when its table is no longer chosen.
  const [tableCell, setTableCell] = useState<SlideTableCellEditing | null>(null);
  // A commenter's text box open to select text in (C18); an editor types in theirs instead.
  const [reading, setReading] = useState<SlideTextEditing | null>(null);
  // The text selected in the box being edited or read; read only while that box is open.
  const [textRange, setTextRange] = useState<SlideBoxTextRange | null>(null);
  // A new comment being written and its anchor as the box opened, and the
  // last box's serial: never reset as a box closes, so a send still
  // waiting never closes a later one.
  const [drafts, setDrafts] = useState<{
    readonly open: {
      readonly draft: SlideCommentDraft;
      readonly anchor: SlideCommentRequestAnchor | null;
    } | null;
    readonly serial: number;
  }>({ open: null, serial: 0 });
  const draft = drafts.open;
  const closeDraft = useCallback(
    () => setDrafts((current) => (current.open === null ? current : { ...current, open: null })),
    [],
  );
  const chooseObjects = useCallback(
    (ids: ReadonlyArray<string>) => {
      choose(ids);
      // Choosing an object shows what it can change.
      if (ids.length > 0) {
        setPanelTab("format");
      }
      setTableCell((cell) => (cell !== null && ids.includes(cell.elementId) ? cell : null));
    },
    [choose],
  );

  const apply = useCallback(
    (...args: Parameters<SlidesSession["apply"]>) => {
      const refused = session.apply(...args);
      setNotice(refused);
      return refused === null;
    },
    [session],
  );
  const readDeck = useCallback(() => session.getSnapshot().deck, [session]);

  // What is selected: the chosen objects with every member of their groups,
  // read against the slide as it is now, so an undo, a reload or another
  // writer that groups them selects the whole group. Objects no longer on the
  // slide are not in it.
  const selection = useMemo(
    () => (currentSlide === undefined ? [] : withWholeGroups(currentSlide.elements, chosen)),
    [currentSlide, chosen],
  );
  const selectedElements = useMemo(() => {
    const ids = new Set(selection);
    return currentSlide === undefined
      ? []
      : elementsBottomUp(currentSlide.elements).filter((el) => ids.has(el.id));
  }, [currentSlide, selection]);
  // A narrow pane's drawer hides while nothing is selected, as during a box
  // selection, unless it shows the slide's own tab.
  const formatShown =
    formatPanel && formatOpen && (selectedElements.length > 0 || panelTab === "slide");
  // Selecting stops at once (a role lowered to view), as does typing in a table cell.
  if (!selectable && (chosen.length > 0 || tableCell !== null)) {
    setChosen([]);
    setTableCell(null);
  }
  const textTools = useSlideTextTools({ slide: currentSlide, selected: selectedElements, apply });
  if (currentSlide?.id !== selectionSlideId) {
    setSelectionSlideId(currentSlide?.id);
    setChosen([]);
    setFormatOpen(false);
    textTools.setEditing(null);
    setTableCell(null);
    setReading(null);
  }
  // Typing stops at once when the role no longer allows editing.
  if (!canEdit && textTools.editing !== null) {
    textTools.setEditing(null);
  }
  // Reading is a commenter's: it ends once the person may edit, or may no longer comment.
  if (reading !== null && (canEdit || comments === undefined || !selectable)) {
    setReading(null);
  }
  // A draft ends with its slide or its object (someone else deleted it), and
  // as soon as the person may no longer comment.
  const draftTarget = draft?.draft.target;
  if (
    draftTarget !== undefined &&
    (comments === undefined ||
      draftTarget.slideId !== currentSlide?.id ||
      (draftTarget.elementId !== null &&
        !currentSlide.elements.some((element) => element.id === draftTarget.elementId)))
  ) {
    closeDraft();
  }
  const openBoxId = textTools.editing?.elementId ?? reading?.elementId;
  const liveTextRange = textRange !== null && textRange.elementId === openBoxId ? textRange : null;
  const onTextRange = useCallback((range: SlideBoxTextRange) => {
    setTextRange((current) =>
      current !== null &&
      current.elementId === range.elementId &&
      current.from === range.from &&
      current.to === range.to &&
      current.text === range.text
        ? current
        : range,
    );
  }, []);
  const commentsOn = comments !== undefined;
  const textReading = useMemo(
    () => (!commentsOn || canEdit ? undefined : { reading, onReadingChange: setReading }),
    [commentsOn, canEdit, reading],
  );
  const comment = useCommentsSide(comments, currentSlide?.id ?? null, setPanelTab, setFormatOpen);
  const { onTextCaret, onSlide, slidePresence } = useSlidesPlace({
    presence,
    slideId: currentSlide?.id,
    selection,
    editingId: textTools.editing?.elementId,
  });
  // A cell an undo or another writer removed ends typing, so a redo never brings it back.
  const liveTableCell = liveSlideTableCell(currentSlide?.elements ?? [], tableCell);
  if (tableCell !== null && liveTableCell === null) {
    setTableCell(null);
  }
  const liveCharts = useMemo(() => studioSlidesDrawnCharts(deck, charts), [deck, charts]);
  const chartIds = useMemo(() => new Set(liveCharts.map((chart) => chart.id)), [liveCharts]);
  const chartData = useChartDataGrid({ deck, selected: selectedElements });
  const images = useMemo(
    () => ({ ...resolvedAssets, ...addedImages }),
    [resolvedAssets, addedImages],
  );
  const inserts = useSlideInsertActions({
    session,
    slideId: currentSlide?.id,
    theme: deck.theme,
    apply,
    choose: chooseObjects,
    editText: (elementId) => textTools.setEditing({ elementId, start: { kind: "end" } }),
    editTable: (elementId) => setTableCell({ elementId, row: 0, column: 0 }),
    onNotice: setNotice,
  });
  const panelTextTools =
    textTools.box !== null
      ? {
          box: textTools.box,
          format: textTools.format,
          onToggleMark: textTools.toggleMark,
          onColor: textTools.setColor,
          onToggleBullets: textTools.toggleBullets,
          onBoxText: textTools.setBoxText,
        }
      : null;

  // What a new comment goes on now: the text selected in a box, else the selected object.
  const commentStart =
    comments === undefined || currentSlide === undefined
      ? null
      : commentStartOf(currentSlide.id, liveTextRange, selectedElements);
  const setTextEditing = textTools.setEditing;
  const anchorOf = comments?.anchorOf;
  const closeComments = comment.close;
  /**
   * Opens the box of a new comment, with its anchor read now; typing or
   * reading in a box ends, so its text shows as the slide draws it. In a
   * narrow window the drawer over the slide folds away, so it never covers
   * the box; the comments open at the new thread once it is made.
   */
  const openDraft = useCallback(
    (next: SlideCommentDraft) => {
      if (anchorOf === undefined) return;
      const anchor = anchorOf(next.target);
      setTextEditing(null);
      setReading(null);
      setTableCell(null);
      if (windowCompact) {
        setFormatOpen(false);
        closeComments();
      }
      setDrafts((current) => ({ open: { draft: next, anchor }, serial: current.serial + 1 }));
    },
    [anchorOf, setTextEditing, windowCompact, closeComments],
  );
  const startComment = () => {
    if (commentStart !== null) openDraft(commentStart);
  };
  const commentAction: SlideCommentAction | null =
    comments === undefined ? null : { enabled: commentStart !== null, start: startComment };
  // The same function while comments stay on, so the rail's thumbnails never draw again for it.
  const commentOnSlide = useCallback(
    (slideId: string) => {
      const index = session.getSnapshot().deck.slides.findIndex((slide) => slide.id === slideId);
      if (index === -1) return;
      goToSlide(index);
      openDraft({ target: { slideId, elementId: null, text: null }, quote: "" });
    },
    [session, goToSlide, openDraft],
  );
  const focusSlide = () =>
    rootRef.current
      ?.querySelector<HTMLElement>('[aria-roledescription="slide canvas"]')
      ?.focus({ preventScroll: true });
  const commentDraft =
    draft === null || comments === undefined || currentSlide === undefined
      ? null
      : {
          draft: draft.draft,
          box: (
            <SlideCommentDraftBox
              key={drafts.serial}
              draft={draft.draft}
              element={currentSlide.elements.find(
                (element) => element.id === draft.draft.target.elementId,
              )}
              slideNumber={safeIndex + 1}
              you={comments.you}
              people={comments.people}
              kept={comments.newCommentDraft}
              onSend={async (body, mentionedUserIds) => {
                const { anchor } = draft;
                const serial = drafts.serial;
                const quote = draft.draft.quote;
                const failure = await comments.create({ anchor, quote, body, mentionedUserIds });
                if (failure === null) {
                  setDrafts((current) =>
                    current.serial === serial ? { ...current, open: null } : current,
                  );
                }
                return failure;
              }}
              onCancel={() => {
                closeDraft();
                focusSlide();
              }}
            />
          ),
        };

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (el === null || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const observer = new ResizeObserver(([entry]) => {
      const width = entry?.contentRect.width ?? 0;
      // A hidden pane measures 0; keep the last layout until it is shown.
      if (width > 0) {
        setPaneWidth(width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  /** Adds a slide after slide `index`, from `layout` or else the layout that slide has. */
  const addSlideAfter = useCallback(
    (index: number, layout?: StudioSlideLayoutId) => {
      const from = layout ?? readDeck().slides[index]?.layout ?? fallbackStudioSlideLayout;
      const command = {
        type: "add_layout_slide",
        index: index + 1,
        slideId: newSlideId(),
        layout: from,
      } as const;
      if (apply([command])) {
        goToSlide(index + 1);
      }
    },
    [apply, readDeck, goToSlide],
  );

  /** Adds the boxes of `layout` the slide lacks; says so when it lacks none. */
  const changeLayout = useCallback(
    (slideId: string, layout: StudioSlideLayoutId) => {
      const now = readDeck();
      const slide = now.slides.find((candidate) => candidate.id === slideId);
      if (slide === undefined) {
        return;
      }
      const roles = missingStudioSlideLayoutRoles(slide, layout, now.theme);
      const command = {
        type: "apply_layout",
        slideId,
        layout,
        roles,
        idPrefix: `el-${crypto.randomUUID()}`,
      } as const;
      if (apply([command]) && roles.length === 0) {
        setNotice(
          `${studioSlideLayoutNames[layout]} adds no boxes here: the slide already has every box it places.`,
        );
      }
    },
    [apply, readDeck],
  );

  const duplicateSlide = useCallback(
    (slideId: string) => {
      const index = deck.slides.findIndex((slide) => slide.id === slideId);
      if (apply([{ type: "duplicate_slide", slideId, newSlideId: newSlideId() }])) {
        goToSlide(index + 1);
      }
    },
    [apply, deck.slides, goToSlide],
  );

  const deleteSlide = useCallback(
    (slideId: string) => {
      apply([{ type: "remove_slide", slideId }]);
    },
    [apply],
  );

  const moveSlide = useCallback(
    (slideId: string, toIndex: number) => {
      apply([{ type: "move_slide", slideId, toIndex }]);
    },
    [apply],
  );

  const setNotes = useCallback(
    (notes: string) => {
      if (currentSlide !== undefined) {
        apply([{ type: "set_notes", slideId: currentSlide.id, notes }], {
          mergeKey: `notes:${currentSlide.id}`,
        });
      }
    },
    [apply, currentSlide],
  );

  const exports = useSlidesExport({ output, onNotice: setNotice });
  const presenting = useSlidesPresenting({
    output,
    title,
    readDeck,
    charts: liveCharts,
    resolvedAssets: images,
    goToSlide,
    onNotice: setNotice,
  });

  const covered = cover !== undefined && cover !== null;
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // The cover's keys are its own: never an undo or a new slide in the deck hidden under it.
    if (covered) {
      return;
    }
    // From anywhere in the editor, the text being typed or read included; left alone where nothing may be commented.
    if (isCommentKey(event)) {
      if (comments !== undefined) {
        event.preventDefault();
        startComment();
      }
      return;
    }
    // A field that is not the deck's (a comment's reply, the deck's name) keeps its own keys.
    if (isOutsideDeckField(event.target)) {
      return;
    }
    if (!narrowReadOnly && undoRedoKey(session, event)) {
      return;
    }
    // T and L insert while the slide or the editor itself has the keys, never
    // from a field, a menu or a button, where they may be typed.
    const onSlideOrEditor =
      event.target === event.currentTarget ||
      (event.target instanceof HTMLElement &&
        event.target.getAttribute("aria-roledescription") === "slide canvas");
    const insert = onSlideOrEditor && canEdit && !event.shiftKey ? slideInsertForKey(event) : null;
    if (insert !== null) {
      event.preventDefault();
      inserts.insert(insert);
      return;
    }
    // Like ⌘Enter, never from a field being typed in, such as the notes or a table cell.
    if (canEdit && isNewSlideKey(event) && !isEditableTarget(event.target)) {
      event.preventDefault();
      addSlideAfter(safeIndex);
      return;
    }
    const from = presentKeyStart(event);
    if (from !== null && !isEditableTarget(event.target)) {
      event.preventDefault();
      presenting.present(from === "start" ? 0 : safeIndex);
    }
  };

  // A press on a part of the editor that takes no focus, such as the grey
  // around the slide, can leave focus on the page itself; undo and redo still
  // belong to the deck there, but not after a press anywhere else in the window.
  useEffect(() => {
    let pressedInEditor = false;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      pressedInEditor =
        event.target instanceof Node && rootRef.current?.contains(event.target) === true;
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.target === document.body && pressedInEditor && !covered && !narrowReadOnly) {
        undoRedoKey(session, event);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [session, covered, narrowReadOnly]);

  /** A press on the grey around the slide is a press on nothing: it clears the selection and keeps the keys on the slide. */
  const onSurroundPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const area = event.currentTarget;
    // A press on the area's own scrollbar scrolls it.
    const onScrollbar =
      area.clientWidth > 0 &&
      (event.nativeEvent.offsetX >= area.clientWidth ||
        event.nativeEvent.offsetY >= area.clientHeight);
    if (event.target !== area || event.button !== 0 || onScrollbar) {
      return;
    }
    event.preventDefault();
    textTools.setEditing(null);
    chooseObjects([]);
    area
      .querySelector<HTMLElement>('[aria-roledescription="slide canvas"]')
      ?.focus({ preventScroll: true });
  };

  const overflow = useMemo(
    () => (currentSlide !== undefined ? checkStudioSlideOverflow(currentSlide) : []),
    [currentSlide],
  );

  // Dimmed (a Space deck that is full, or whose edits wait to be rescued),
  // its editing controls are out of reach of pointer and keyboard alike,
  // but the zoom stays in reach to read the deck by.
  // Without the header there is no ⋯ to hold the zoom, so a narrow pane keeps it here.
  const toolbarZoom = !compact || hideHeader;
  const toolbarRow = (dimmed: boolean): ReactNode => {
    // Scrolls sideways rather than push the status past the pane's edge.
    const tools = (
      <Toolbar aria-label="Edit" className="min-w-0 gap-0.5 overflow-x-auto [scrollbar-width:none]">
        <ToolbarButton
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Undo"
              aria-keyshortcuts="Meta+Z"
              disabled={!canUndo}
              onClick={session.undo}
              className="shrink-0 text-foreground/75"
            />
          }
        >
          <Undo2Icon aria-hidden="true" />
        </ToolbarButton>
        <ToolbarButton
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Redo"
              aria-keyshortcuts="Shift+Meta+Z"
              disabled={!canRedo}
              onClick={session.redo}
              className="shrink-0 text-foreground/75"
            />
          }
        >
          <Redo2Icon aria-hidden="true" />
        </ToolbarButton>
        {!toolbarZoom || dimmed ? null : <ZoomMenu zoom={zoom} onZoomChange={setZoom} />}
        {canEdit && currentSlide !== undefined ? (
          <>
            <ToolbarSeparator />
            <StudioSlidesInsertTools
              compact={compact}
              onInsert={inserts.insert}
              onNewSlide={() => addSlideAfter(safeIndex)}
            />
          </>
        ) : null}
        {canEdit && currentSlide !== undefined && toolbarText ? (
          // In a narrow pane the text tools are in the Format drawer, as in the design.
          <StudioSlidesTextToolbar
            box={textTools.box}
            theme={deck.theme}
            format={textTools.format}
            onToggleMark={textTools.toggleMark}
            onColor={textTools.setColor}
            onToggleBullets={textTools.toggleBullets}
            onBoxText={textTools.setBoxText}
          />
        ) : null}
        {canEdit && currentSlide !== undefined && !toolbarText ? <ToolbarSeparator /> : null}
        {canEdit && currentSlide !== undefined ? (
          <ObjectMenus
            compact={compact}
            slide={currentSlide}
            selected={selectedElements}
            alignToSlide={alignToSlide}
            onAlignToSlideChange={setAlignToSlide}
            apply={apply}
          />
        ) : null}
      </Toolbar>
    );
    const status = (
      <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
        {!canEdit ? <span>Read-only</span> : null}
        {canEdit && currentSlide !== undefined && !windowCompact ? (
          // A narrow window has them in the Format drawer's Slide tab (F31a).
          <div className="flex items-center gap-0.5 text-foreground">
            <SlideLayoutMenu
              current={currentSlide.layout}
              onChoose={(layout) => changeLayout(currentSlide.id, layout)}
            />
            <SlideThemeMenu
              theme={deck.theme}
              onChoose={(theme) => apply([{ type: "set_theme", theme }])}
            />
          </div>
        ) : null}
        {problem?.kind === "conflict" && bannerProblem === null ? (
          <Button type="button" variant="outline" size="sm" onClick={() => setClosedProblem(null)}>
            Not saved
          </Button>
        ) : saving ? (
          <span role="status">Saving…</span>
        ) : null}
        {overflow.length > 0 ? (
          <OverflowBadge slideNumber={safeIndex + 1} issues={overflow} compact={compact} />
        ) : null}
        {compact && formatPanel ? (
          // At the end, as in the narrow design, where the tools' scrolling never hides it.
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={formatShown}
            onClick={() => {
              // With nothing selected, the drawer opens on the slide's own tab.
              if (!formatShown && selectedElements.length === 0) {
                setPanelTab("slide");
              }
              // The drawer shows one tab: Format there takes the comments' place.
              if (!formatShown) comment.close();
              setFormatOpen(!formatShown);
            }}
            className="font-normal text-muted-foreground aria-pressed:bg-accent aria-pressed:text-foreground"
          >
            <PanelRightIcon aria-hidden="true" />
            Format
          </Button>
        ) : null}
      </div>
    );
    return (
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-2.5">
        {dimmed ? (
          <div
            inert
            data-testid="slides-toolbar-dimmed"
            className="flex min-w-0 flex-1 items-center justify-between gap-2 opacity-35"
          >
            {tools}
            {status}
          </div>
        ) : (
          <>
            {tools}
            {status}
          </>
        )}
        {dimmed && toolbarZoom ? <ZoomMenu zoom={zoom} onZoomChange={setZoom} /> : null}
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      onKeyDown={handleKeyDown}
      aria-label={`${title} slides editor`}
      role="region"
      // Takes focus from a press on anything in it that takes none, so its keys keep working.
      tabIndex={-1}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background text-xs outline-none"
    >
      {hideHeader ? null : (
        <header
          {...outsideDeckKeys}
          className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-pane-border px-3.5"
        >
          {headerLead ?? (
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex size-7 shrink-0 items-center justify-center rounded-sm bg-kind-slides-tile text-kind-slides">
                <PresentationIcon aria-hidden="true" className="size-4" />
              </span>
              <div className="flex min-w-0 flex-col">
                <h2 className="truncate text-heading font-semibold text-foreground">{title}</h2>
                <span className="flex items-center gap-[5px] truncate text-xs text-muted-foreground">
                  <LockIcon aria-hidden="true" className="size-[11px] shrink-0" />
                  {subtitle}
                </span>
              </div>
            </div>
          )}
          <div className="flex shrink-0 items-center gap-2">
            {headerTrail}
            <SlidesPresentMenu
              currentNumber={safeIndex + 1}
              presenterViewOffered={presenting.presenterViewOffered}
              presenterViewOn={presenting.presenterViewOn}
              onPresenterViewChange={presenting.setPresenterViewOn}
              onPresent={(from) => presenting.present(from === "start" ? 0 : safeIndex)}
            />
            <DropdownMenu
              onOpenChange={moreAfterMenu.onOpenChange}
              onOpenChangeComplete={moreAfterMenu.onOpenChangeComplete}
            >
              <DropdownMenuTrigger
                render={
                  <Button
                    ref={moreAfterMenu.trigger}
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="More"
                    className="text-muted-foreground"
                  />
                }
              >
                <EllipsisIcon aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-52">
                <DownloadItems
                  kind="slides"
                  disabled={busy}
                  onDownload={(format) => void exports.exportDeck(format)}
                />
                {compact ? (
                  // A narrow pane's toolbar has no room for zoom, as in the design.
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuRadioGroup
                      value={zoomLabel(zoom)}
                      onValueChange={(label) =>
                        setZoom(zoomChoices.find((choice) => zoomLabel(choice) === label) ?? "fit")
                      }
                    >
                      <DropdownMenuLabel>Zoom</DropdownMenuLabel>
                      {zoomChoices.map((choice) => (
                        <DropdownMenuRadioItem
                          key={zoomLabel(choice)}
                          value={zoomLabel(choice)}
                          closeOnSelect
                        >
                          {zoomLabel(choice)}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </>
                ) : null}
                {menuGroups.map((group, groupIndex) => (
                  <DropdownMenuGroup key={group.label ?? groupIndex}>
                    <DropdownMenuSeparator />
                    {group.label !== undefined ? (
                      <DropdownMenuLabel>{group.label}</DropdownMenuLabel>
                    ) : null}
                    {group.items.map((item) => (
                      <DropdownMenuItem
                        key={item.label}
                        disabled={item.disabled === true}
                        onSelect={() =>
                          item.leavesEditor === true ? leave(item.onSelect) : item.onSelect()
                        }
                      >
                        {item.label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuGroup>
                ))}
                {moreMenu?.(moreAfterMenu.afterClose)}
              </DropdownMenuContent>
            </DropdownMenu>
            {onClose !== undefined ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Close"
                aria-busy={leaving}
                onClick={() => leave(onClose)}
                className="text-muted-foreground"
              >
                <XIcon aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        </header>
      )}
      <div className="flex min-h-0 min-w-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {belowHeader}
          {cover}
          <div hidden={covered} className="flex min-h-0 min-w-0 flex-1 flex-col">
            {narrowReadOnly ? (
              <SlidesNarrowReadOnlyBar
                zoom={toolbarZoom ? <ZoomMenu zoom={zoom} onZoomChange={setZoom} /> : null}
              />
            ) : (
              (renderToolbar ?? defaultToolbar)({
                zoom: toolbarZoom ? <ZoomMenu zoom={zoom} onZoomChange={setZoom} /> : null,
                comment: commentAction,
                toolbar: toolbarRow(false),
                dimmedToolbar: toolbarRow(true),
              })
            )}

            {bannerProblem?.kind === "conflict" ? (
              <StudioConflictBanner
                documentNoun="deck"
                message={bannerProblem.message}
                latestVersionNumber={bannerProblem.latestVersionNumber}
                onReloadLatest={bannerProblem.reload}
                onReapplyEdit={bannerProblem.reapply}
                onDismiss={() => setClosedProblem(bannerProblem)}
              />
            ) : null}
            {bannerProblem?.kind === "error" ? (
              <StudioErrorBanner
                documentNoun="deck"
                message={bannerProblem.message}
                onDismiss={() => setClosedProblem(bannerProblem)}
              />
            ) : null}
            {notice !== null ? (
              <div
                role="status"
                className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/60 px-3 py-1.5 text-xs text-foreground"
              >
                <span>{notice}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Dismiss"
                  onClick={() => {
                    // Close only the notice showing, so a session notice under the
                    // editor's own shows next.
                    if (ownNotice !== null) {
                      setNotice(null);
                    } else {
                      setClosedNotice(sessionNotice);
                    }
                  }}
                  className="[&_svg]:size-3.5"
                >
                  <XIcon aria-hidden="true" />
                </Button>
              </div>
            ) : null}

            {alternateView ?? (
              <div className="relative flex min-h-0 flex-1">
                {windowCompact ? null : (
                  <StudioSlidesRail
                    deck={deck}
                    charts={liveCharts}
                    resolvedAssets={images}
                    currentIndex={safeIndex}
                    canEdit={canEdit}
                    compact={compact}
                    {...(slidePresence === undefined ? {} : { slidePresence })}
                    changes={changes}
                    onSelect={goToSlide}
                    onAddAfter={addSlideAfter}
                    onChangeLayout={changeLayout}
                    onDuplicate={duplicateSlide}
                    onDelete={deleteSlide}
                    onMove={moveSlide}
                    {...(commentsOn ? { onCommentOnSlide: commentOnSlide } : {})}
                  />
                )}
                <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
                  <div
                    onPointerDown={onSurroundPointerDown}
                    onDragOver={(event) => {
                      if (canEdit && event.dataTransfer.types.includes("Files")) {
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "copy";
                      }
                    }}
                    onDrop={(event) => {
                      if (canEdit && event.dataTransfer.files.length > 0) {
                        event.preventDefault();
                        void inserts.insertPictures(pictureFiles(event.dataTransfer.files));
                      }
                    }}
                    className="flex min-h-0 flex-1 overflow-auto bg-slide-stage px-6 pb-6 pt-10 [container-type:size]"
                  >
                    {currentSlide !== undefined ? (
                      <StudioSlidesStage
                        key={currentSlide.id}
                        slide={currentSlide}
                        slideNumber={safeIndex + 1}
                        theme={deck.theme}
                        charts={liveCharts}
                        resolvedAssets={images}
                        chartIds={chartIds}
                        pictureIds={pictureIds}
                        canEdit={canEdit}
                        keepDragWhenLocked={narrowReadOnly}
                        selectable={selectable}
                        zoom={zoom}
                        selection={selection}
                        onChosenChange={chooseObjects}
                        apply={apply}
                        readDeck={readDeck}
                        onNotice={setNotice}
                        editing={textTools.editing}
                        onEditingChange={textTools.setEditing}
                        onTextFormatChange={textTools.onFormatChange}
                        onTextControls={textTools.onControls}
                        onTextShortcut={textTools.runShortcut}
                        onPastePictures={(files) => {
                          void inserts.insertPictures(files);
                        }}
                        tableCell={liveTableCell}
                        onTableCellChange={setTableCell}
                        {...(onSlide === undefined ? {} : { presence: onSlide })}
                        {...(onTextCaret === undefined ? {} : { onTextCaret })}
                        {...(comments === undefined ? {} : { comments: comments.marks })}
                        changes={changes?.get(currentSlide.id)}
                        {...(textReading === undefined ? {} : { textReading })}
                        {...(commentsOn ? { onTextRange } : {})}
                        commentDraft={commentDraft}
                      />
                    ) : null}
                  </div>
                  {chartData.open !== null && currentSlide !== undefined ? (
                    <SlidesChartDataOverlay
                      compact={compact}
                      slideId={currentSlide.id}
                      elementId={chartData.open.element.id}
                      chart={chartData.open.chart}
                      canEdit={canEdit}
                      apply={apply}
                      onNotice={setNotice}
                      onClose={() => {
                        chartData.close();
                        rootRef.current
                          ?.querySelector<HTMLElement>('[aria-roledescription="slide canvas"]')
                          ?.focus({ preventScroll: true });
                      }}
                    />
                  ) : null}
                  {currentSlide !== undefined && !windowCompact ? (
                    <StudioSlidesNotes
                      key={currentSlide.id}
                      slideNumber={safeIndex + 1}
                      notes={currentSlide.notes ?? ""}
                      canEdit={canEdit}
                      onChange={setNotes}
                    />
                  ) : null}
                  {currentSlide !== undefined && windowCompact && notesOpen ? (
                    // Over the filmstrip, opened by its Notes; Escape folds them away.
                    <div
                      onKeyDown={(event) => {
                        if (event.key === "Escape" && !event.defaultPrevented) {
                          event.preventDefault();
                          foldNotes();
                        }
                      }}
                      className="flex shrink-0 flex-col"
                    >
                      <StudioSlidesNotes
                        key={currentSlide.id}
                        slideNumber={safeIndex + 1}
                        notes={currentSlide.notes ?? ""}
                        canEdit={canEdit}
                        onChange={setNotes}
                        onFold={foldNotes}
                      />
                    </div>
                  ) : null}
                  {windowCompact ? (
                    <StudioSlidesFilmstrip
                      deck={deck}
                      charts={liveCharts}
                      resolvedAssets={images}
                      currentIndex={safeIndex}
                      canEdit={canEdit}
                      {...(slidePresence === undefined ? {} : { slidePresence })}
                      changes={changes}
                      onSelect={goToSlide}
                      onAddAfter={addSlideAfter}
                      onChangeLayout={changeLayout}
                      onDuplicate={duplicateSlide}
                      onDelete={deleteSlide}
                      onMove={moveSlide}
                      {...(commentsOn ? { onCommentOnSlide: commentOnSlide } : {})}
                      notesOpen={notesOpen}
                      onNotesOpenChange={setNotesOpen}
                      notesButtonRef={notesButtonRef}
                    />
                  ) : null}
                </div>
                {currentSlide !== undefined &&
                formatPanel &&
                (!compact || formatShown || comment.shown) ? (
                  // Beside the slide when there is room; over its right side in a narrow pane.
                  <div
                    className={compact ? "absolute inset-y-0 right-0 z-10 flex shadow-lg" : "flex"}
                  >
                    <StudioSlidesFormatPanel
                      slide={currentSlide}
                      slideNumber={safeIndex + 1}
                      tab={comment.shown ? "comments" : panelTab}
                      onTabChange={comment.onTabChange}
                      comments={comment.tab}
                      selected={selectedElements}
                      canEdit={canEdit}
                      alignToSlide={alignToSlide}
                      onAlignToSlideChange={setAlignToSlide}
                      apply={apply}
                      theme={deck.theme}
                      images={images}
                      textTools={panelTextTools}
                      tableCell={liveTableCell}
                      onTableCellChange={setTableCell}
                      chartTools={chartData.panel}
                      comment={commentAction ?? undefined}
                      {...(windowCompact && canEdit
                        ? {
                            slideMenus: (
                              <>
                                <SlideLayoutMenu
                                  current={currentSlide.layout}
                                  onChoose={(layout) => changeLayout(currentSlide.id, layout)}
                                />
                                <SlideThemeMenu
                                  theme={deck.theme}
                                  onChoose={(theme) => apply([{ type: "set_theme", theme }])}
                                />
                              </>
                            ),
                          }
                        : {})}
                      drawer={
                        compact
                          ? {
                              onClose: () => {
                                setFormatOpen(false);
                                comment.close();
                              },
                            }
                          : null
                      }
                      onReplaceImage={() => {
                        const only =
                          selectedElements.length === 1 ? selectedElements[0] : undefined;
                        if (only?.kind === "image") {
                          inserts.replacePicture(only.id);
                        }
                      }}
                    />
                  </div>
                ) : null}
                {!formatPanel && comments !== undefined && comment.shown ? (
                  <div
                    className={compact ? "absolute inset-y-0 right-0 z-10 flex shadow-lg" : "flex"}
                  >
                    <SlidesCommentsPanel
                      openCount={comments.openCount}
                      drawer={compact ? { onClose: comment.close } : null}
                    >
                      <div {...outsideDeckKeys} className="contents">
                        {comments.panel}
                      </div>
                    </SlidesCommentsPanel>
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </div>
        {sidePanel}
      </div>

      {/* Every picture chosen from a file, to insert or to replace one, comes in here. */}
      <input
        ref={inserts.fileInput.ref}
        type="file"
        accept={slideImageAccept}
        multiple
        hidden
        tabIndex={-1}
        aria-hidden="true"
        onChange={inserts.fileInput.onChange}
      />

      <AlertDialog
        open={asking}
        onOpenChange={(open) => {
          if (!open) {
            cancelLeave();
          }
        }}
      >
        <AlertDialogContent className="sm:max-w-[440px]">
          <AlertDialogHeader>
            <AlertDialogTitle>Leave without saving?</AlertDialogTitle>
            <AlertDialogDescription>
              Your latest changes to this deck have not been saved. If you leave now, they may be
              lost.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction variant="destructive" action={confirmLeave}>
              Leave without saving
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {exports.saved !== null ? (
        <SlidesExportToast
          key={exports.saved.serial}
          saved={exports.saved}
          onDismiss={exports.dismiss}
        />
      ) : null}

      {presenting.inWindow !== null ? (
        <StudioSlidesPresentation
          slides={presenting.inWindow.deck.slides}
          theme={presenting.inWindow.deck.theme}
          charts={presenting.inWindow.charts}
          resolvedAssets={presenting.inWindow.resolvedAssets}
          startIndex={presenting.inWindow.startIndex}
          onExit={presenting.endInWindow}
        />
      ) : null}
    </div>
  );
});

/**
 * The editor's side of a Space deck's comments (`comments`): the slide
 * shown told to the host, and the panel's tabs. Choosing Format or Slide
 * closes the comments; choosing Comments opens them.
 */
function useCommentsSide(
  comments: StudioSlidesComments | undefined,
  slideId: string | null,
  setPanelTab: (tab: Exclude<SlidesPanelTab, "comments">) => void,
  setFormatOpen: (open: boolean) => void,
) {
  const onSlideShown = comments?.onSlideShown;
  useEffect(() => {
    onSlideShown?.(slideId);
  }, [onSlideShown, slideId]);
  const shown = comments?.open === true;
  const onOpenChange = comments?.onOpenChange;
  const onTabChange = useCallback(
    (tab: SlidesPanelTab) => {
      if (tab === "comments") {
        onOpenChange?.(true);
        return;
      }
      if (shown) {
        onOpenChange?.(false);
        // In a narrow pane the drawer stays open, on the tab chosen.
        setFormatOpen(true);
      }
      setPanelTab(tab);
    },
    [onOpenChange, shown, setPanelTab, setFormatOpen],
  );
  const close = useCallback(() => onOpenChange?.(false), [onOpenChange]);
  const hasComments = comments !== undefined;
  const openCount = comments?.openCount;
  const panel = comments?.panel;
  // Kept stable so the memoized format panel skips editor renders that change nothing here.
  const tab = useMemo(
    () =>
      hasComments
        ? {
            openCount: openCount ?? 0,
            content: (
              <div {...outsideDeckKeys} className="contents">
                {panel}
              </div>
            ),
          }
        : undefined,
    [hasComments, openCount, panel],
  );
  return { shown, onTabChange, close, tab };
}

/** What a new comment would go on: the text selected in a box, else the selected object. */
const commentStartOf = (
  slideId: string,
  range: SlideBoxTextRange | null,
  selected: ReadonlyArray<StudioSlideElement>,
): SlideCommentDraft | null => {
  if (range !== null && range.from < range.to) {
    return {
      target: { slideId, elementId: range.elementId, text: { from: range.from, to: range.to } },
      quote: truncateDocCommentQuote(range.text),
    };
  }
  const object = commentedObjectOf(selected);
  return object === null
    ? null
    : { target: { slideId, elementId: object.id, text: null }, quote: "" };
};

/** The toolbar as it is, where no host puts anything in its place. */
const defaultToolbar = (slot: SlidesToolbarSlot): ReactNode => slot.toolbar;

const zoomChoices: ReadonlyArray<SlidesZoom> = ["fit", 0.5, 0.75, 1, 1.5, 2];

const zoomLabel = (zoom: SlidesZoom) => (zoom === "fit" ? "Fit" : `${Math.round(zoom * 100)}%`);

const noOthers: ReadonlyArray<DeckCollaborator> = [];

/**
 * A shared deck's side of the editor (`presence`; nothing in Studio): the
 * others on the current slide and on each slide, and this window's place
 * told to `onPlace` as it moves. The caret in a text box being typed in
 * goes from the text editor straight to `onPlace`, never through a render.
 */
function useSlidesPlace(input: {
  readonly presence: StudioSlidesPresence | undefined;
  readonly slideId: string | undefined;
  readonly selection: ReadonlyArray<string>;
  readonly editingId: string | undefined;
}) {
  const { presence, slideId, selection, editingId } = input;
  const onPlace = presence?.onPlace;
  const others = presence?.others ?? noOthers;
  // Read at each place, so a new `onPlace` never ends the old place with a
  // `null` and sends it again: only leaving the editor sends `null`.
  const onPlaceNow = useRef(onPlace);
  const caret = useRef<{
    readonly objectId: string;
    readonly anchor: number;
    readonly head: number;
  } | null>(null);
  const where = useRef({ slideId, selection, editingId });
  const tell = useCallback(() => {
    const now = where.current;
    const send = onPlaceNow.current;
    if (send === undefined || now.slideId === undefined) {
      return;
    }
    const typing =
      now.editingId !== undefined && caret.current?.objectId === now.editingId
        ? caret.current
        : null;
    send(deckPlaceOf({ slideId: now.slideId, objectIds: now.selection, text: typing }));
  }, []);
  // Before the effect below, so its place goes to the latest `onPlace`.
  useEffect(() => {
    onPlaceNow.current = onPlace;
  }, [onPlace]);
  useEffect(() => {
    where.current = { slideId, selection, editingId };
    if (editingId === undefined) {
      caret.current = null;
    }
    tell();
  }, [tell, slideId, selection, editingId]);
  useEffect(() => () => onPlaceNow.current?.(null), []);
  const onTextCaret = useCallback(
    (objectId: string, anchor: number, head: number) => {
      caret.current = { objectId, anchor, head };
      tell();
    },
    [tell],
  );
  const slidePresence = useMemo(
    () => (presence === undefined ? undefined : peopleBySlide(others)),
    [presence, others],
  );
  const onSlide = useMemo(
    () =>
      presence === undefined ? undefined : others.filter((each) => each.slides.slideId === slideId),
    [presence, others, slideId],
  );
  return {
    onTextCaret: presence === undefined ? undefined : onTextCaret,
    onSlide,
    slidePresence,
  };
}

/**
 * The toolbar's Align and Arrange menus, for the selected objects. In a narrow
 * pane Align moves into Arrange, as in the design.
 */
function ObjectMenus({
  slide,
  selected,
  alignToSlide,
  onAlignToSlideChange,
  apply,
  compact,
}: {
  readonly slide: StudioSlide;
  readonly selected: ReadonlyArray<StudioSlideElement>;
  readonly alignToSlide: boolean;
  readonly onAlignToSlideChange: (toSlide: boolean) => void;
  readonly apply: (commands: ReadonlyArray<StudioSlidesCommand>) => boolean;
  readonly compact: boolean;
}) {
  const nothing = selected.length === 0;
  const trigger = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      disabled={nothing}
      className="shrink-0 gap-1 font-normal text-muted-foreground [&_svg]:size-2.5"
    />
  );
  const alignItems = (
    <DropdownMenuGroup>
      <DropdownMenuLabel>To the {alignTarget(selected, alignToSlide)}</DropdownMenuLabel>
      {alignments.map(({ alignment, label }) => (
        <DropdownMenuItem
          key={alignment}
          onClick={() => apply([alignCommand(slide, selected, alignment, alignToSlide)])}
        >
          {label}
        </DropdownMenuItem>
      ))}
      {selected.length > 1 ? (
        <DropdownMenuItem onClick={() => onAlignToSlideChange(!alignToSlide)}>
          {alignToSlide ? "Align to the selection instead" : "Align to the slide instead"}
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuSeparator />
      {distributions.map(({ axis, label }) => (
        <DropdownMenuItem
          key={axis}
          disabled={!canDistribute(selected)}
          onClick={() => apply([distributeCommand(slide, selected, axis)])}
        >
          {label}
        </DropdownMenuItem>
      ))}
    </DropdownMenuGroup>
  );
  return (
    <>
      {compact ? null : (
        <DropdownMenu>
          <DropdownMenuTrigger render={trigger}>
            Align
            <ChevronDownIcon aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-48">
            {alignItems}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger render={trigger}>
          Arrange
          <ChevronDownIcon aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-52">
          {compact ? (
            <>
              {alignItems}
              <DropdownMenuSeparator />
            </>
          ) : null}
          {arrangements.map(({ to, label, code, shiftKey }) => {
            const shortcut = arrangeShortcut(code, shiftKey);
            return (
              <DropdownMenuItem
                key={to}
                aria-keyshortcuts={shortcut.keys}
                onClick={() => apply([arrangeCommand(slide, selected, to)])}
              >
                <span className="flex-1">{label}</span>
                <span className="text-muted-foreground">{shortcut.shown}</span>
              </DropdownMenuItem>
            );
          })}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            aria-keyshortcuts="Meta+G"
            disabled={!canGroup(selected)}
            onClick={() => apply([groupCommand(slide, selected)])}
          >
            <span className="flex-1">Group</span>
            <span className="text-muted-foreground">⌘G</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            aria-keyshortcuts="Shift+Meta+G"
            disabled={!canUngroup(selected)}
            onClick={() => apply([ungroupCommand(slide, selected)])}
          >
            <span className="flex-1">Ungroup</span>
            <span className="text-muted-foreground">⇧⌘G</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

function ZoomMenu({
  zoom,
  onZoomChange,
}: {
  readonly zoom: SlidesZoom;
  readonly onZoomChange: (zoom: SlidesZoom) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={`Zoom, ${zoomLabel(zoom)}`}
            className="shrink-0 gap-1 font-normal text-muted-foreground [&_svg]:size-2.5"
          />
        }
      >
        {zoomLabel(zoom)}
        <ChevronDownIcon aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-28">
        {zoomChoices.map((choice) => (
          <DropdownMenuItem key={zoomLabel(choice)} onClick={() => onZoomChange(choice)}>
            {zoomLabel(choice)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function OverflowBadge({
  slideNumber,
  issues,
  compact,
}: {
  readonly slideNumber: number;
  readonly issues: ReturnType<typeof checkStudioSlideOverflow>;
  /** In a narrow pane the badge shows only the count. */
  readonly compact: boolean;
}) {
  const words = issues.length === 1 ? "1 overflow" : `${issues.length} overflows`;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="slides-overflow-badge"
            aria-label={`Layout overflow warnings, ${words}`}
            className="gap-1 border-control-border text-foreground"
          />
        }
      >
        <AlertTriangleIcon aria-hidden="true" />
        {compact ? issues.length : words}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuLabel>Layout check on slide {slideNumber}</DropdownMenuLabel>
        {issues.map((issue, index) => (
          <DropdownMenuItem key={`${issue.elementId}-${issue.kind}-${index}`} disabled>
            {issue.message}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AnchoredCommentsMode,
  AnchoredCommentsView,
  AnchoredThread,
  AnchoredThreadGroup,
} from "../lib/anchoredComments.ts";
import type { CommentDraft } from "../lib/commentDrafts.ts";
import type { SharePerson } from "../lib/docShare.ts";
import type { DocCommentsController } from "../lib/useDocComments.ts";
import { cn } from "../lib/utils.ts";
import { CommentThreadCard } from "./comment-thread.tsx";
import { Notice } from "./notice.tsx";

/**
 * The comments of a document whose comments stand on its parts (a deck's
 * slides, a workbook's sheets), from boards B13 and B14: a summary of the
 * part shown ("This slide · 2 open") with a switch to the whole document,
 * then its open threads in reading order, each with its pin's number and
 * what it is on. The selected thread opens with its replies, a reply box
 * and its own Resolve button; the others show their first message and how
 * many replies. Under them, "N resolved …" shows the resolved ones.
 *
 * Kind-neutral: every word comes from {@link AnchoredCommentsCopy} and
 * `labelOf`, so a deck (`deck-comments-panel.tsx`) and a workbook each
 * wrap it with their own.
 */

/** The panel's words, by kind of document. */
export interface AnchoredCommentsCopy {
  /** "This slide · 2 open", "All slides · 3 open". */
  readonly summary: (mode: AnchoredCommentsMode, openCount: number) => string;
  /**
   * The switch to the other mode: "All slides" in `scope`, "This slide" in
   * `all`. `null` for a document with no parts (a whiteboard), always
   * listed whole: the resolved ones' button stands there instead.
   */
  readonly switchTo: ((mode: AnchoredCommentsMode) => string) | null;
  /** "1 resolved on this slide", "3 resolved in this deck". */
  readonly resolved: (mode: AnchoredCommentsMode, count: number) => string;
  /** The same button once the resolved threads show: "Hide resolved". */
  readonly hideResolved: string;
  /** A part's heading in the whole document's list ("Slide 3"); `null` for threads on no part. Answers `null` for no heading. */
  readonly scopeHeading: (scopeId: string | null) => string | null;
  /** Nothing open: "No open comments on this slide.", "No open comments." */
  readonly empty: (mode: AnchoredCommentsMode) => string;
  readonly loading: string;
}

export function AnchoredCommentsPanel<TAnchor>({
  view,
  mode,
  onModeChange,
  copy,
  labelOf,
  comments,
  people,
  activeCommentId,
  onSelectComment,
  focusRequest = 0,
  replyDraftOf,
}: {
  view: AnchoredCommentsView<TAnchor>;
  mode: AnchoredCommentsMode;
  onModeChange: (mode: AnchoredCommentsMode) => void;
  copy: AnchoredCommentsCopy;
  /** What a thread is on, as its card says it ("On the chart"), in `mode`. */
  labelOf: (thread: AnchoredThread<TAnchor>, mode: AnchoredCommentsMode) => string;
  comments: DocCommentsController;
  /** The workspace's people, for `@` and for naming mentions. */
  people: ReadonlyArray<SharePerson>;
  activeCommentId: string | null;
  onSelectComment: (commentId: string) => void;
  /** New each time the selected thread should take the focus (picked on the canvas). */
  focusRequest?: number | undefined;
  /** Where each thread's reply is written, for replies that outlive the open thread. */
  replyDraftOf?: (commentId: string) => CommentDraft;
}) {
  const [showResolved, setShowResolved] = useState(false);
  const namesById = useMemo(
    () => new Map(people.map((person) => [person.userId, person.name])),
    [people],
  );
  const list = useRef<HTMLDivElement>(null);

  // A request to focus a resolved thread (an Inbox link) shows the resolved
  // ones, once per request, as soon as the thread is listed among them.
  const [expandedFor, setExpandedFor] = useState(0);
  if (focusRequest !== 0 && focusRequest !== expandedFor && activeCommentId !== null) {
    const isActive = (thread: AnchoredThread<TAnchor>) => thread.comment.id === activeCommentId;
    const resolved =
      mode === "scope" ? view.currentResolved : view.allResolved.flatMap((group) => group.threads);
    const open =
      mode === "scope" ? view.currentOpen : view.allOpen.flatMap((group) => group.threads);
    if (resolved.some(isActive)) {
      setExpandedFor(focusRequest);
      setShowResolved(true);
    } else if (open.some(isActive)) {
      setExpandedFor(focusRequest);
    }
  }

  const openCount = mode === "scope" ? view.counts.openInScope : view.counts.open;
  const resolvedCount = mode === "scope" ? view.counts.resolvedInScope : view.counts.resolved;
  const resolvedShown = showResolved && resolvedCount > 0;
  const nothingOpen = openCount === 0;
  const listed =
    mode === "scope"
      ? [...view.currentOpen, ...(resolvedShown ? view.currentResolved : [])]
      : [...view.allOpen, ...(resolvedShown ? view.allResolved : [])].flatMap(
          (group) => group.threads,
        );
  const activeListed = listed.some((thread) => thread.comment.id === activeCommentId);

  // Each request focuses once, as soon as its card is listed: a thread on
  // another slide is listed only once that slide shows.
  const focusedRequest = useRef(0);
  useEffect(() => {
    if (focusRequest === 0 || focusRequest === focusedRequest.current) return;
    if (activeCommentId === null || !activeListed) return;
    const card = [
      ...(list.current?.querySelectorAll<HTMLElement>("[data-comment-card]") ?? []),
    ].find((element) => element.dataset["commentCard"] === activeCommentId);
    if (card === undefined) return;
    focusedRequest.current = focusRequest;
    card.focus();
  }, [focusRequest, activeCommentId, activeListed]);

  const card = (thread: AnchoredThread<TAnchor>) => {
    const active = thread.comment.id === activeCommentId;
    return (
      <CommentThreadCard
        key={thread.comment.id}
        comment={thread.comment}
        active={active}
        look="anchored"
        head={
          <ThreadHead pinNumber={thread.pinNumber} active={active} label={labelOf(thread, mode)} />
        }
        actions={comments}
        people={people}
        namesById={namesById}
        onSelect={() => onSelectComment(thread.comment.id)}
        replyDraft={replyDraftOf?.(thread.comment.id)}
      />
    );
  };
  const threads = (
    scoped: ReadonlyArray<AnchoredThread<TAnchor>>,
    groups: ReadonlyArray<AnchoredThreadGroup<TAnchor>>,
  ) =>
    mode === "scope"
      ? scoped.map(card)
      : groups.map((group) => {
          const heading = copy.scopeHeading(group.scopeId);
          return (
            <section
              key={group.scopeId ?? ""}
              aria-label={heading ?? undefined}
              className="flex flex-col gap-[10px]"
            >
              {heading === null ? null : (
                <h3 className="px-[6px] pt-1 text-xs/4 font-semibold text-muted-foreground/80">
                  {heading}
                </h3>
              )}
              {group.threads.map(card)}
            </section>
          );
        });
  const resolvedButton = (className: string) =>
    resolvedCount === 0 ? null : (
      <button
        type="button"
        aria-expanded={resolvedShown}
        onClick={() => setShowResolved(!resolvedShown)}
        className={cn(
          "rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
          className,
        )}
      >
        {resolvedShown ? copy.hideResolved : copy.resolved(mode, resolvedCount)}
      </button>
    );

  return (
    <section
      aria-label="Comments"
      ref={list}
      className="flex min-h-0 flex-1 flex-col gap-[10px] overflow-y-auto px-[10px] pb-3"
    >
      <div className="flex items-center justify-between gap-2 px-[6px] pt-3">
        <p className="truncate text-xs/4 font-semibold text-muted-foreground/80">
          {copy.summary(mode, openCount)}
        </p>
        {copy.switchTo === null ? (
          resolvedButton("shrink-0 text-xs/4")
        ) : (
          <button
            type="button"
            onClick={() => onModeChange(mode === "scope" ? "all" : "scope")}
            className="shrink-0 rounded-sm text-xs/4 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            {copy.switchTo(mode)}
          </button>
        )}
      </div>
      <Notice text={comments.error} />
      {comments.loading && comments.comments.length === 0 ? (
        <p className="px-[6px] text-[13px]/[18px] text-muted-foreground">{copy.loading}</p>
      ) : null}
      {nothingOpen && !comments.loading && comments.error === null ? (
        <p className="px-[6px] text-[13px]/[18px] text-muted-foreground">{copy.empty(mode)}</p>
      ) : null}
      {threads(view.currentOpen, view.allOpen)}
      {copy.switchTo === null
        ? null
        : resolvedButton("self-start px-[6px] py-1 text-left text-[13px]/[18px]")}
      {resolvedShown ? threads(view.currentResolved, view.allResolved) : null}
    </section>
  );
}

/** A thread's pin number (when it has a pin) and what it is on. */
function ThreadHead({
  pinNumber,
  active,
  label,
}: {
  pinNumber: number | null;
  active: boolean;
  label: string;
}) {
  return (
    <span className="flex min-w-0 items-center gap-[6px]">
      {pinNumber === null ? null : (
        <span
          data-pin-number={pinNumber}
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded-full text-[10px] leading-none font-bold",
            active ? "bg-foreground text-background" : "bg-clay text-clay-foreground",
          )}
        >
          {pinNumber}
        </span>
      )}
      <span className="truncate text-xs/4 text-muted-foreground">{label}</span>
    </span>
  );
}

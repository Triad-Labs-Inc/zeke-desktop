import type { CommentAnchor } from "@zeke/doc-editor";
import { ImageIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import {
  type CommentFilter,
  commentsShown,
  isOpenComment,
  mentionedIdsIn,
} from "../lib/docComments.ts";
import type { SharePerson } from "../lib/docShare.ts";
import type { DocCommentsController } from "../lib/useDocComments.ts";
import { cn } from "../lib/utils.ts";
import { CommentComposerCore, CommentThreadCard } from "./comment-thread.tsx";
import { Notice } from "./notice.tsx";

/**
 * The comments beside an open doc, from boards U4, S5 and C4: 332 wide,
 * a 44-high header ("Comments" and the open count, Open and Resolved once
 * something is resolved, and ×), then the new comment being written (its
 * quote on a yellow bar) and the comments, oldest first. The selected
 * comment opens with its replies, a reply box and Resolve (or Reopen);
 * the others show their first message and how many replies they have.
 * A comment on an image (board b20IB) shows a quiet Image chip beside its
 * caption, if any, in place of quoted text.
 *
 * Only someone who may comment ever sees it (`doc-page.tsx`).
 */

/** What a new comment is being written about: text, a whole block (an image), or the doc. */
export interface CommentDraft {
  /** The words it quotes: the selected text, or the image's caption. */
  readonly quote: string;
  /** The text it marks, or `null` for a block or the doc. */
  readonly anchor: CommentAnchor | null;
  /** The block it stands on (an image), or `null`. */
  readonly targetBlockId: string | null;
}
export function DocCommentsPanel({
  comments,
  people,
  you,
  draft,
  draftKey,
  onDraftDone,
  activeCommentId,
  onSelectComment,
  focusRequest,
  filter,
  onFilter,
  onClose,
}: {
  comments: DocCommentsController;
  /** The workspace's people, for `@` and for naming mentions. */
  people: ReadonlyArray<SharePerson>;
  you: { readonly userId: string; readonly name: string };
  /** What a new comment is being written about, or `null`. */
  draft: CommentDraft | null;
  /** New for each new draft, so its box takes the focus. */
  draftKey: number;
  /** The draft with this key was sent (`true`) or dropped (`false`); a newer one stays. */
  onDraftDone: (draftKey: number, sent: boolean) => void;
  activeCommentId: string | null;
  onSelectComment: (commentId: string) => void;
  /** New each time the selected comment should take the focus (picked in the doc). */
  focusRequest: number;
  filter: CommentFilter;
  onFilter: (filter: CommentFilter) => void;
  onClose: () => void;
}) {
  const openCount = comments.comments.filter(isOpenComment).length;
  const resolvedCount = comments.comments.length - openCount;
  // The filter shows Open again once nothing is resolved.
  const shownFilter = resolvedCount === 0 ? "open" : filter;
  const shown = commentsShown(comments.comments, shownFilter);
  const namesById = useMemo(
    () => new Map(people.map((person) => [person.userId, person.name])),
    [people],
  );
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (focusRequest === 0 || activeCommentId === null) return;
    const card = [
      ...(list.current?.querySelectorAll<HTMLElement>("[data-comment-card]") ?? []),
    ].find((element) => element.dataset["commentCard"] === activeCommentId);
    card?.focus();
  }, [focusRequest, activeCommentId]);

  return (
    <aside
      aria-label="Comments"
      className="flex w-[332px] shrink-0 flex-col border-l border-border bg-background"
    >
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-1">
          {resolvedCount === 0 ? (
            <h2 className="flex items-center gap-1.5 px-1 text-[13.5px]/[18px] font-semibold text-foreground">
              Comments
              {openCount > 0 ? (
                <span className="text-xs/[18px] font-normal text-muted-foreground">
                  {openCount}
                </span>
              ) : null}
            </h2>
          ) : (
            <>
              <h2 className="sr-only">Comments</h2>
              <FilterButton
                label="Open"
                count={openCount}
                pressed={shownFilter === "open"}
                onPress={() => onFilter("open")}
              />
              <FilterButton
                label="Resolved"
                count={resolvedCount}
                pressed={shownFilter === "resolved"}
                onPress={() => onFilter("resolved")}
              />
            </>
          )}
        </div>
        <button
          type="button"
          aria-label="Close comments"
          onClick={onClose}
          className="flex size-[26px] shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        >
          <XIcon aria-hidden="true" className="size-[15px]" strokeWidth={2.2} />
        </button>
      </header>
      <div ref={list} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3.5">
        {draft === null ? null : (
          <NewComment
            key={draftKey}
            draft={draft}
            comments={comments}
            people={people}
            you={you}
            onDone={(sent) => onDraftDone(draftKey, sent)}
          />
        )}
        <Notice text={comments.error} />
        {shown.length === 0 && draft === null && !comments.loading && comments.error === null ? (
          <p className="px-1 text-[13px]/[18px] text-muted-foreground">
            {shownFilter === "open" ? "No open comments." : "No resolved comments."}
          </p>
        ) : null}
        {shown.map((comment) => {
          const active = comment.id === activeCommentId;
          return (
            <CommentThreadCard
              key={comment.id}
              comment={comment}
              active={active}
              look="doc"
              head={
                <CommentTarget
                  quote={comment.quote}
                  targetBlockId={comment.targetBlockId}
                  bar={active ? "active" : "resting"}
                />
              }
              actions={comments}
              people={people}
              namesById={namesById}
              onSelect={() => onSelectComment(comment.id)}
            />
          );
        })}
      </div>
    </aside>
  );
}

function FilterButton({
  label,
  count,
  pressed,
  onPress,
}: {
  label: string;
  count: number;
  pressed: boolean;
  onPress: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={`${label}, ${count}`}
      aria-pressed={pressed}
      onClick={onPress}
      className={cn(
        "flex h-7 items-center gap-1.5 rounded-[7px] px-2.5 text-[13.5px]/[18px] focus-visible:outline-2 focus-visible:outline-ring",
        pressed ? "bg-muted font-semibold text-foreground" : "font-medium text-muted-foreground",
      )}
    >
      {label}
      <span className="text-xs/[18px] font-normal text-muted-foreground">{count}</span>
    </button>
  );
}

/** A comment's quote: 3 wide bar, then the text. */
function Quote({ text, bar }: { text: string; bar: "draft" | "active" | "resting" }) {
  return (
    <span className="flex gap-2">
      <span
        aria-hidden="true"
        className={cn(
          "w-[3px] shrink-0 rounded-[2px]",
          bar === "draft" && "bg-comment-draft",
          bar === "active" && "bg-clay",
          bar === "resting" && "bg-border",
        )}
      />
      <span className="line-clamp-3 min-w-0 text-[13px]/[19px] whitespace-pre-wrap text-muted-foreground">
        {text}
      </span>
    </span>
  );
}

/** The quiet chip that says a comment stands on an image, with its caption when it has one. */
function ImageTarget({ caption, bar }: { caption: string; bar: "draft" | "active" | "resting" }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="flex h-5 shrink-0 items-center gap-1 rounded-[5px] border border-border bg-muted px-1.5 text-xs/4 font-medium text-muted-foreground">
        <ImageIcon aria-hidden="true" className="size-3" strokeWidth={2.2} />
        Image
      </span>
      {caption.trim() === "" ? null : (
        <span
          className={cn(
            "line-clamp-1 min-w-0 text-[13px]/[19px] text-muted-foreground",
            bar === "active" && "text-foreground",
          )}
        >
          {caption}
        </span>
      )}
    </span>
  );
}

/** What a comment stands on, as its card shows it: an image's chip, or its quote. */
function CommentTarget({
  quote,
  targetBlockId,
  bar,
}: {
  quote: string;
  targetBlockId: string | null | undefined;
  bar: "draft" | "active" | "resting";
}) {
  if (targetBlockId !== null && targetBlockId !== undefined) {
    return <ImageTarget caption={quote} bar={bar} />;
  }
  return quote.trim() === "" ? null : <Quote text={quote} bar={bar} />;
}

/** The box for a new comment (board U4): the quote, the person's avatar and text, then Cancel and Comment. */
function NewComment({
  draft,
  comments,
  people,
  you,
  onDone,
}: {
  draft: CommentDraft;
  comments: DocCommentsController;
  people: ReadonlyArray<SharePerson>;
  you: { readonly userId: string; readonly name: string };
  onDone: (sent: boolean) => void;
}) {
  return (
    <section
      aria-label="New comment"
      className="flex flex-col gap-3 rounded-xl border-[1.5px] border-foreground bg-background p-3"
    >
      <CommentTarget quote={draft.quote} targetBlockId={draft.targetBlockId} bar="draft" />
      <CommentComposerCore
        you={you}
        people={people}
        kept={comments.drafts.newComment}
        onSend={(value) =>
          comments.createComment({
            body: value.text,
            quote: draft.quote,
            // A comment on an image marks no text: its block id instead.
            ...(draft.targetBlockId === null
              ? { anchor: draft.anchor }
              : { anchor: null, targetBlockId: draft.targetBlockId }),
            mentionedUserIds: mentionedIdsIn(value.text, value.picks),
          })
        }
        onDone={onDone}
      />
    </section>
  );
}

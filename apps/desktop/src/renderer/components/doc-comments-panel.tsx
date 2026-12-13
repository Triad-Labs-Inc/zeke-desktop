import type { CommentAnchor } from "@zeke/doc-editor";
import { ImageIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DocCommentEncoded, DocCommentReplyEncoded } from "../../docsIpc.ts";
import {
  bodySegments,
  type CommentFilter,
  commentsShown,
  isOpenComment,
  mentionedIdsIn,
} from "../lib/docComments.ts";
import type { SharePerson } from "../lib/docShare.ts";
import { relativeTime } from "../lib/relativeTime.ts";
import type { DocCommentsController } from "../lib/useDocComments.ts";
import { useNow } from "../lib/useNow.ts";
import { cn } from "../lib/utils.ts";
import { CommentField, type CommentText, emptyCommentText } from "./doc-comment-field.tsx";
import { Notice } from "./notice.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { Button } from "./ui/button.tsx";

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
  /** New for each new draft, so its box starts empty and takes the focus. */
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
        {shown.map((comment) => (
          <CommentCard
            key={comment.id}
            comment={comment}
            active={comment.id === activeCommentId}
            comments={comments}
            people={people}
            namesById={namesById}
            onSelect={() => onSelectComment(comment.id)}
          />
        ))}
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
  const [value, setValue] = useState<CommentText>(emptyCommentText);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const empty = value.text.trim() === "";
  // Closed while its send was out: the answer belongs to no box any more.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const send = () => {
    if (empty || sending) return;
    setSending(true);
    setError(null);
    void comments
      .createComment({
        body: value.text,
        quote: draft.quote,
        // A comment on an image marks no text: its block id instead.
        ...(draft.targetBlockId === null
          ? { anchor: draft.anchor }
          : { anchor: null, targetBlockId: draft.targetBlockId }),
        mentionedUserIds: mentionedIdsIn(value.text, value.picks),
      })
      .then((failure) => {
        if (!mounted.current) return;
        setSending(false);
        if (failure === null) {
          onDone(true);
        } else {
          setError(failure);
        }
      });
  };

  return (
    <section
      aria-label="New comment"
      className="flex flex-col gap-3 rounded-xl border-[1.5px] border-foreground bg-background p-3"
    >
      <CommentTarget quote={draft.quote} targetBlockId={draft.targetBlockId} bar="draft" />
      <div className="flex gap-2.5">
        <InitialAvatar userId={you.userId} name={you.name} size="quote" />
        <CommentField
          value={value}
          onChange={setValue}
          people={people}
          label="Comment"
          placeholder="Add a comment"
          submitOn="mod-enter"
          onSubmit={send}
          onEscape={() => onDone(false)}
          autoFocus
        />
      </div>
      <Notice text={error} />
      <div className="flex items-center justify-between gap-2">
        <p className="text-[12.5px]/[18px] text-muted-foreground">@ to mention</p>
        <div className="flex gap-1.5">
          <Button
            variant="outline"
            className="h-7 rounded-[7px] border-border px-2.5 text-[13px]/[18px]"
            onClick={() => onDone(false)}
          >
            Cancel
          </Button>
          <Button
            className="h-7 rounded-[7px] px-2.5 text-[13px]/[18px] font-semibold"
            disabled={empty || sending}
            onClick={send}
          >
            Comment
          </Button>
        </div>
      </div>
    </section>
  );
}

/** A comment's or reply's author, when, and text (board C4). */
function Message({
  message,
  namesById,
}: {
  message: DocCommentEncoded | DocCommentReplyEncoded;
  namesById: ReadonlyMap<string, string>;
}) {
  const now = useNow(60_000);
  const at = Date.parse(message.createdAt);
  const names = message.mentionedUserIds.flatMap((id) => {
    const name = namesById.get(id);
    return name === undefined ? [] : [name];
  });
  return (
    <span className="flex gap-2.5">
      <InitialAvatar userId={message.authorId} name={message.authorName} size="quote" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[13.5px]/[18px] font-semibold text-foreground">
            {message.authorName}
          </span>
          <span className="shrink-0 text-xs/[18px] text-muted-foreground">
            {Number.isNaN(at) ? null : relativeTime(at, now)}
          </span>
        </span>
        <span className="text-sm/[21px] whitespace-pre-wrap text-foreground wrap-anywhere">
          {bodySegments(message.body, names).map((segment, index) =>
            segment.mention ? (
              <span key={index} className="font-medium text-mention">
                {segment.text}
              </span>
            ) : (
              <span key={index}>{segment.text}</span>
            ),
          )}
        </span>
      </span>
    </span>
  );
}

const repliesWord = (count: number) => (count === 1 ? "1 reply" : `${count} replies`);

/**
 * One comment. Resting: its quote on a grey bar, its first message and
 * how many replies. Selected (`active`): a clay bar, every reply, then the
 * reply box with Resolve, or Reopen for a resolved comment.
 */
function CommentCard({
  comment,
  active,
  comments,
  people,
  namesById,
  onSelect,
}: {
  comment: DocCommentEncoded;
  active: boolean;
  comments: DocCommentsController;
  people: ReadonlyArray<SharePerson>;
  namesById: ReadonlyMap<string, string>;
  onSelect: () => void;
}) {
  const resolved = !isOpenComment(comment);
  return (
    <article
      aria-label={`Comment by ${comment.authorName}`}
      className={cn(
        "flex flex-col rounded-xl border border-border bg-background p-3",
        active ? "gap-3.5 shadow-xs" : "gap-2.5",
      )}
    >
      <button
        type="button"
        data-comment-card={comment.id}
        aria-expanded={active}
        onClick={onSelect}
        className="flex flex-col gap-2.5 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <CommentTarget
          quote={comment.quote}
          targetBlockId={comment.targetBlockId}
          bar={active ? "active" : "resting"}
        />
        <Message message={comment} namesById={namesById} />
        {!active && comment.replies.length > 0 ? (
          <span className="pt-0.5 pl-[34px] text-[12.5px]/[18px] text-muted-foreground">
            {repliesWord(comment.replies.length)}
          </span>
        ) : null}
      </button>
      {active ? (
        <>
          {comment.replies.map((reply) => (
            <Message key={reply.id} message={reply} namesById={namesById} />
          ))}
          {resolved && comment.resolvedByName !== null ? (
            <p className="text-[12.5px]/[18px] text-muted-foreground">
              Resolved by {comment.resolvedByName}
            </p>
          ) : null}
          <ReplyBar comment={comment} comments={comments} people={people} />
        </>
      ) : null}
    </article>
  );
}

/** The reply box under a selected comment, with Resolve or Reopen at its end (boards C4, S5). */
function ReplyBar({
  comment,
  comments,
  people,
}: {
  comment: DocCommentEncoded;
  comments: DocCommentsController;
  people: ReadonlyArray<SharePerson>;
}) {
  const [value, setValue] = useState<CommentText>(emptyCommentText);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const resolved = !isOpenComment(comment);

  const finish = (failure: string | null, after?: () => void) => {
    setBusy(false);
    setError(failure);
    if (failure === null) after?.();
  };
  const reply = () => {
    if (value.text.trim() === "" || busy) return;
    const sent = value;
    setBusy(true);
    void comments
      .replyToComment(comment.id, {
        body: sent.text,
        mentionedUserIds: mentionedIdsIn(sent.text, sent.picks),
      })
      // Text typed while the reply was out stays.
      .then((failure) =>
        finish(failure, () =>
          setValue((current) => (current === sent ? emptyCommentText : current)),
        ),
      );
  };
  const toggleResolved = () => {
    if (busy) return;
    setBusy(true);
    void comments.setResolved(comment.id, !resolved).then((failure) => finish(failure));
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex min-h-9 items-center gap-2 rounded-lg border border-border px-2.5 py-1.5">
        <CommentField
          value={value}
          onChange={setValue}
          people={people}
          label="Reply"
          placeholder="Reply, or @ a person"
          submitOn="enter"
          onSubmit={reply}
          className="text-sm/5"
        />
        <button
          type="button"
          onClick={toggleResolved}
          disabled={busy}
          className="shrink-0 rounded-sm text-[13px]/5 font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
        >
          {resolved ? "Reopen" : "Resolve"}
        </button>
      </div>
      <Notice text={error} />
    </div>
  );
}

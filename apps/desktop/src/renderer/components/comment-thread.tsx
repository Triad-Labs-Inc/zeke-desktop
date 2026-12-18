import { type ReactNode, useEffect, useRef, useState } from "react";
import type { DocCommentEncoded, DocCommentReplyEncoded } from "../../docsIpc.ts";
import { bodySegments, isOpenComment, mentionedIdsIn } from "../lib/docComments.ts";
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
 * The pieces of a comment thread every comments panel shares: a
 * message, the reply bar, the card a thread sits in, and the box a new
 * comment is written in. A doc's panel (`doc-comments-panel.tsx`, boards
 * U4, S5, C4) draws them in its `"doc"` look; a deck's or a workbook's
 * (`anchored-comments-panel.tsx`, boards B13, B14) in its `"anchored"`
 * look, with Resolve beside the reply box rather than in it.
 */

/** Which panel draws a thread: a doc's, or one whose comments stand on slides or sheets. */
export type CommentThreadLook = "doc" | "anchored";

/** What a thread needs to reply to and resolve its comment. */
export type CommentThreadActions = Pick<DocCommentsController, "replyToComment" | "setResolved">;

/** Someone writing a comment. */
export interface CommentAuthor {
  readonly userId: string;
  readonly name: string;
}

/**
 * The speech bubble that stands for comments where there is no word for
 * them: a deck's Comments button (board B7) and a commenter's chip and
 * Comment button (board C18).
 */
export function CommentBubbleIcon({
  className,
  strokeWidth = 2,
}: {
  className: string;
  strokeWidth?: number;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M4 5h16v11H9l-5 4z" />
    </svg>
  );
}

/** A comment's or reply's author, when, and text (board C4). */
export function CommentMessage({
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

export const repliesWord = (count: number) => (count === 1 ? "1 reply" : `${count} replies`);

/**
 * The reply box under a selected comment, with Resolve (or Reopen): at
 * the box's end in a doc (boards C4, S5), or as its own outline button
 * beside it on a deck or a workbook (boards B13, B14).
 */
export function CommentReplyBar({
  comment,
  actions,
  people,
  look,
}: {
  comment: DocCommentEncoded;
  actions: CommentThreadActions;
  people: ReadonlyArray<SharePerson>;
  look: CommentThreadLook;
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
    void actions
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
    void actions.setResolved(comment.id, !resolved).then((failure) => finish(failure));
  };

  if (look === "anchored") {
    return (
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center rounded-lg border border-border px-[10px] py-[6px]">
            <CommentField
              value={value}
              onChange={setValue}
              people={people}
              label="Reply"
              placeholder="Reply"
              submitOn="enter"
              onSubmit={reply}
              className="text-[13px]/[18px] placeholder:text-muted-foreground/80"
            />
          </div>
          <button
            type="button"
            onClick={toggleResolved}
            disabled={busy}
            className="shrink-0 rounded-lg border border-border px-[10px] py-[5px] text-xs/4 font-medium text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
          >
            {resolved ? "Reopen" : "Resolve"}
          </button>
        </div>
        <Notice text={error} />
      </div>
    );
  }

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

/**
 * One comment thread. Resting: `head` (what it is on), its first message
 * and how many replies. Selected (`active`): every reply, who resolved
 * it, then the reply bar. A doc's card (`"doc"`) is 12 px round and
 * lifts when selected; an anchored one (`"anchored"`, boards B13, B14) is
 * 10 px round and takes a 1.5 px ink border when selected.
 */
export function CommentThreadCard({
  comment,
  active,
  look,
  head,
  actions,
  people,
  namesById,
  onSelect,
}: {
  comment: DocCommentEncoded;
  active: boolean;
  look: CommentThreadLook;
  /** What the thread is on, above its first message: a quote, or a pin's number and a label. */
  head: ReactNode;
  actions: CommentThreadActions;
  people: ReadonlyArray<SharePerson>;
  namesById: ReadonlyMap<string, string>;
  onSelect: () => void;
}) {
  const resolved = !isOpenComment(comment);
  const anchored = look === "anchored";
  return (
    <article
      aria-label={`Comment by ${comment.authorName}`}
      className={cn(
        anchored
          ? cn(
              "flex flex-col gap-[10px] rounded-[10px] bg-background p-3",
              active ? "border-[1.5px] border-foreground" : "border border-border",
            )
          : cn(
              "flex flex-col rounded-xl border border-border bg-background p-3",
              active ? "gap-3.5 shadow-xs" : "gap-2.5",
            ),
      )}
    >
      <button
        type="button"
        data-comment-card={comment.id}
        aria-expanded={active}
        onClick={onSelect}
        className={cn(
          "flex flex-col rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
          anchored ? "gap-[10px]" : "gap-2.5",
        )}
      >
        {head}
        <CommentMessage message={comment} namesById={namesById} />
        {!active && comment.replies.length > 0 ? (
          <span
            className={
              anchored
                ? "pl-[34px] text-xs/4 text-muted-foreground"
                : "pt-0.5 pl-[34px] text-[12.5px]/[18px] text-muted-foreground"
            }
          >
            {repliesWord(comment.replies.length)}
          </span>
        ) : null}
      </button>
      {active ? (
        <>
          {comment.replies.map((reply) => (
            <CommentMessage key={reply.id} message={reply} namesById={namesById} />
          ))}
          {resolved && comment.resolvedByName !== null ? (
            <p className="text-[12.5px]/[18px] text-muted-foreground">
              Resolved by {comment.resolvedByName}
            </p>
          ) : null}
          <CommentReplyBar comment={comment} actions={actions} people={people} look={look} />
        </>
      ) : null}
    </article>
  );
}

/**
 * A new comment's text and its send, for any box a new comment is
 * written in (a doc's, a slide's, a cell's): `send` sends the text once,
 * never while a send is out or the text is empty, and keeps it with the
 * calm sentence `onSend` answers when the comment could not be made.
 * `onSent` runs once it was, unless the box closed meanwhile.
 */
export function useCommentSend(
  onSend: (text: CommentText) => Promise<string | null>,
  onSent?: () => void,
) {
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
    void onSend(value).then((failure) => {
      if (!mounted.current) return;
      setSending(false);
      setError(failure);
      if (failure === null) onSent?.();
    });
  };
  return { value, setValue, empty, sending, error, send };
}

/**
 * The box a new comment is written in (board U4): the writer's avatar and
 * text, then "@ to mention", Cancel and Comment. `onSend` answers `null`
 * once sent, or one calm sentence, shown under the box; `onDone` says the
 * box was sent (`true`) or dropped (`false`). Put it in its own wrapper,
 * with what the comment is on above it.
 */
export function CommentComposerCore({
  you,
  people,
  onSend,
  onDone,
}: {
  you: CommentAuthor;
  people: ReadonlyArray<SharePerson>;
  onSend: (text: CommentText) => Promise<string | null>;
  onDone: (sent: boolean) => void;
}) {
  const { value, setValue, empty, sending, error, send } = useCommentSend(onSend, () =>
    onDone(true),
  );

  return (
    <>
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
    </>
  );
}

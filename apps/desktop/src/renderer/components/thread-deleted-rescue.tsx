import type { ChannelMessagesViewEncoded } from "@zeke/shared";
import { CheckIcon, PaperclipIcon, TrashIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import {
  deletedMessageText,
  keptDraftLine,
  parentDeletedReplyLine,
} from "../lib/messageDeletes.ts";
import { useCopyFeedback } from "../lib/useCopyFeedback.ts";
import { Button } from "./ui/button.tsx";

type UnsentReply = NonNullable<ChannelMessagesViewEncoded["thread"]>["unsent"][number];

const unsentHeadings: Record<UnsentReply["status"], string> = {
  sending: "Sending reply…",
  waiting: "Waiting to send",
  "not-sent": parentDeletedReplyLine,
};

/**
 * What the thread panel shows once its parent was deleted with no reply
 * left (`status` `deleted`): nothing can be sent there any more, so
 * nothing the person wrote is lost. The deleted message as a quiet
 * notice; each of their unsent replies as a card (preserving text,
 * attached file names, status, and Copy text / Discard when available);
 * what they were typing (kept as the draft) as a card with Copy draft;
 * and Close thread at the foot.
 *
 * The focus fallen to the page's body with the text box goes to Close
 * thread only after a delete the person confirmed themselves
 * (`focusAfterDeleted`); deleted elsewhere while they typed, it goes to
 * the panel, never onto a button their next Space or Enter would press.
 * Discarding a card gives the focus to this region, not the page.
 */
export function ThreadDeletedRescue({
  unsent,
  draft,
  onDiscard,
  onClose,
  focusAfterDeleted,
}: {
  /** The person's replies the server never saved. */
  unsent: ReadonlyArray<UnsentReply>;
  /** What the person had typed in the reply box, trimmed; `""` for nothing. */
  draft: string;
  /** Discards one unsent reply by its `clientMessageId`. */
  onDiscard: (clientMessageId: string) => Promise<unknown>;
  onClose: () => Promise<unknown>;
  focusAfterDeleted: (closeButton: HTMLElement | null) => void;
}) {
  const region = useRef<HTMLDivElement>(null);
  // As it was when the thread was deleted: the server forgets the draft with
  // the thread, and the words must stay here to copy.
  const [keptDraft] = useState(draft);
  const discardedByUser = useRef(false);
  // A discarded card takes its focused button with it: the focus comes
  // here rather than falling to the page's body.
  const shownCount = useRef(unsent.length);
  useEffect(() => {
    const fewer = unsent.length < shownCount.current;
    shownCount.current = unsent.length;
    if (fewer && discardedByUser.current) {
      discardedByUser.current = false;
      const active = document.activeElement;
      if (active === null || active === document.body) {
        region.current?.focus();
      }
    }
  }, [unsent.length]);

  const discard = (clientMessageId: string) => {
    discardedByUser.current = true;
    return onDiscard(clientMessageId);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={region}
        tabIndex={-1}
        aria-label="Kept from a deleted thread"
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4 outline-none"
      >
        <p className="flex items-center gap-2.5 rounded-lg border border-border px-3 py-2.5 text-muted-foreground">
          <TrashIcon aria-hidden="true" className="size-[15px] shrink-0" />
          {deletedMessageText}
        </p>
        {unsent.map((row) => (
          <RescueCard
            key={row.clientMessageId}
            heading={unsentHeadings[row.status]}
            problem={row.problem}
            text={row.text}
            fileNames={row.files?.map((file) => file.name) ?? []}
            copyLabel="Copy text"
            onDiscard={row.canDelete ? () => discard(row.clientMessageId) : null}
          />
        ))}
        {keptDraft === "" ? null : (
          <RescueCard
            heading={keptDraftLine}
            problem={null}
            text={keptDraft}
            fileNames={[]}
            copyLabel="Copy draft"
            onDiscard={null}
          />
        )}
      </div>
      <footer className="flex shrink-0 justify-end border-t border-border px-4 py-3">
        <CloseDeletedThread onClose={onClose} focusAfterDeleted={focusAfterDeleted} />
      </footer>
    </div>
  );
}

/**
 * The Close thread button of a thread whose parent was deleted. When it
 * comes, `focusAfterDeleted` decides where a focus fallen to the page's
 * body goes (the reply box that had it goes with the list): to this
 * button after the person's own delete, else to the panel.
 */
function CloseDeletedThread({
  onClose,
  focusAfterDeleted,
}: {
  onClose: () => Promise<unknown>;
  focusAfterDeleted: (closeButton: HTMLElement | null) => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [focusOnce] = useState(() => focusAfterDeleted);
  useEffect(() => {
    focusOnce(button.current);
  }, [focusOnce]);
  return (
    <Button ref={button} variant="outline" onClick={onClose}>
      Close thread
    </Button>
  );
}

/**
 * One piece of the person's writing kept to copy: a quiet heading, any
 * typed text (selectable), attached file names, Copy, and Discard when it
 * can be thrown away. Its buttons are described by the content so each
 * says which it is.
 */
function RescueCard({
  heading,
  problem,
  text,
  fileNames,
  copyLabel,
  onDiscard,
}: {
  heading: string;
  problem: string | null;
  text: string;
  fileNames: ReadonlyArray<string>;
  copyLabel: string;
  onDiscard: (() => Promise<unknown>) | null;
}) {
  const headingId = useId();
  const contentId = useId();
  const hasText = text.trim() !== "";
  const hasContent = hasText || fileNames.length > 0;
  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-2 rounded-lg border border-border px-3 py-2.5"
    >
      <div className="flex flex-col gap-0.5">
        <h3 id={headingId} className="text-xs font-medium text-muted-foreground">
          {heading}
        </h3>
        {problem !== null && problem !== heading ? (
          <p className="text-xs text-muted-foreground">{problem}</p>
        ) : null}
      </div>
      {hasContent ? (
        <div id={contentId} className="flex flex-col gap-1.5">
          {hasText ? (
            <p className="text-detail whitespace-pre-wrap wrap-anywhere select-text">{text}</p>
          ) : null}
          {fileNames.length === 0 ? null : (
            <ul aria-label="Attached files" className="flex flex-wrap gap-1.5">
              {fileNames.map((name, index) => (
                <li
                  key={`${index}:${name}`}
                  className="inline-flex max-w-full items-center gap-1 rounded border border-border bg-muted/40 px-2 py-0.5 text-xs text-foreground"
                >
                  <PaperclipIcon
                    aria-hidden="true"
                    className="size-3 shrink-0 text-muted-foreground"
                  />
                  <span className="truncate">{name}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
      {hasText || onDiscard !== null ? (
        <div className="flex flex-wrap items-center gap-2">
          {hasText ? (
            <CopyButton
              text={text}
              label={copyLabel}
              describedBy={hasContent ? contentId : headingId}
            />
          ) : null}
          {onDiscard === null ? null : (
            <Button
              variant="ghost"
              size="sm"
              aria-describedby={hasContent ? contentId : headingId}
              onClick={onDiscard}
            >
              Discard
            </Button>
          )}
        </div>
      ) : null}
    </section>
  );
}

/**
 * Copies `text` and says "Copied" for a moment, on the button and to a
 * screen reader. A failed copy says so until the next try; the log gets
 * a fixed sentence, never the text.
 */
function CopyButton({
  text,
  label,
  describedBy,
}: {
  text: string;
  label: string;
  describedBy: string;
}) {
  const { result, copy } = useCopyFeedback("Could not copy a reply kept from a deleted thread", {
    reportFailure: true,
  });
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        aria-describedby={describedBy}
        onClick={() => void copy(text)}
      >
        {result === "copied" ? (
          <>
            <CheckIcon aria-hidden="true" />
            Copied
          </>
        ) : (
          label
        )}
      </Button>
      <span aria-live="polite" className="text-xs text-muted-foreground">
        {result === "failed" ? "Zeke could not copy it." : null}
        {result === "copied" ? <span className="sr-only">Copied</span> : null}
      </span>
    </>
  );
}

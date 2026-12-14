import type { DocRole } from "@zeke/shared";
import { FileTextIcon } from "lucide-react";
import { createContext, memo, type ReactNode, use } from "react";
import { docTitleOf } from "../lib/docsSidebar.ts";
import { formatTime } from "../lib/messageGroups.ts";
import { roleWords } from "../lib/docShare.ts";
import { InitialAvatar } from "./person-avatar.tsx";
import { Button } from "./ui/button.tsx";

/**
 * Opens a doc in Docs from a card in a message list. The main area sets
 * it, since it holds the pages and the docs; a list without it (none
 * today) draws Open off.
 */
export const OpenDocContext = createContext<((docId: string) => void) | null>(null);

/**
 * The card of a shared doc, from the board "A5 · Shared with a person: a
 * card in the DM": the doc's icon, its title, "Doc · Can edit" and Open.
 */
export function DocCard({
  title,
  role,
  onOpen,
}: {
  title: string;
  role: DocRole;
  onOpen: (() => void) | null;
}) {
  return (
    <div className="flex max-w-[440px] items-center gap-3 rounded-[10px] border border-border bg-muted/40 px-3 py-2.5">
      <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-background">
        <FileTextIcon
          aria-hidden="true"
          strokeWidth={1.75}
          className="size-[17px] text-foreground"
        />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="truncate text-[13.5px]/[18px] font-semibold text-foreground">
          {docTitleOf(title)}
        </p>
        <p className="text-xs/4 text-muted-foreground">Doc · {roleWords[role]}</p>
      </div>
      <Button
        variant="outline"
        className="h-7 rounded-[7px] px-3 text-[12.5px]/4"
        disabled={onOpen === null}
        onClick={() => onOpen?.()}
        aria-label={`Open ${docTitleOf(title)}`}
      >
        Open
      </Button>
    </div>
  );
}

/**
 * A doc card in a message list: who shared it and when, then the card.
 * It has no menu: nobody edits, deletes, reacts to or replies to a card.
 * Memoised on plain values, like the list's other rows.
 */
export const DocCardRow = memo(function DocCardRow({
  messageId,
  docId,
  title,
  role,
  authorId,
  authorName,
  sentAt,
  when,
  startsGroup,
  dayHeading = null,
  dayLabel = null,
  renderDayHeading,
}: {
  messageId: string;
  docId: string;
  title: string;
  role: DocRole;
  authorId: string | null;
  authorName: string | null;
  sentAt: string;
  /** The time as the list words it (`MessageLayout.when`). */
  when: string;
  startsGroup: boolean;
  /** The day line above the row, when passed directly. */
  dayHeading?: ReactNode;
  /** Plain day label rendered via `renderDayHeading`, keeping `memo` effective. */
  dayLabel?: string | null;
  renderDayHeading?: (label: string) => ReactNode;
}) {
  const openDoc = use(OpenDocContext);
  const name = authorName ?? "Deleted account";
  const resolvedDayHeading =
    dayHeading ??
    (dayLabel !== null && renderDayHeading !== undefined ? renderDayHeading(dayLabel) : null);
  return (
    <li data-message-id={messageId} className="group/line px-6">
      {resolvedDayHeading}
      <div className={startsGroup ? "flex gap-3 pt-3" : "flex gap-3"}>
        {startsGroup ? (
          <InitialAvatar userId={authorId} name={authorName} />
        ) : (
          // Shows on hover or keyboard focus, as a grouped message's time does.
          <time
            dateTime={sentAt}
            className="flex w-8 shrink-0 justify-end text-[11px]/[22px] whitespace-nowrap text-message-meta opacity-0 group-focus-within/line:opacity-100 group-hover/line:opacity-100"
          >
            {formatTime(sentAt)}
          </time>
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          {startsGroup ? (
            <p className="flex min-w-0 items-baseline gap-2">
              <span className="truncate font-semibold">{name}</span>
              <time dateTime={sentAt} className="shrink-0 text-xs/[22px] text-message-meta">
                {when}
              </time>
            </p>
          ) : (
            <span className="sr-only">{name}</span>
          )}
          <DocCard
            title={title}
            role={role}
            onOpen={openDoc === null ? null : () => openDoc(docId)}
          />
        </div>
      </div>
    </li>
  );
});

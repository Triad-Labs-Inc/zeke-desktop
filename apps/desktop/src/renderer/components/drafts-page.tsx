import { draftKeyOf } from "@zeke/shared/draftKeys";
import { LockIcon, Trash2Icon } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { conversationParticipants, isConversation, placeName } from "../lib/conversations.ts";
import { filesWords } from "../lib/followedThreads.ts";
import { relativeTime } from "../lib/relativeTime.ts";
import {
  draftAttachmentsOf,
  useAttachmentActions,
  useAttachmentsState,
} from "../lib/useAttachments.ts";
import { type ChannelsController, channelsOf } from "../lib/useChannels.ts";
import { draftLine, type ListedDraft, useDrafts } from "../lib/useDrafts.ts";
import { useNow } from "../lib/useNow.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WindowDrafts } from "../lib/windowDrafts.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { PageHeader } from "./page-header.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { Button } from "./ui/button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * Drafts, a page of Home's: everything the person began to write in the
 * workspace and did not send, newest first (`useDrafts`). A click goes to
 * the chat, or its thread, with the words in the box and the caret after
 * them; the bin deletes one at once, on every device.
 */
export function DraftsPage({
  entry,
  channels,
  pages,
  drafts,
  notices,
}: {
  entry: AccountWorkspace;
  channels: ChannelsController;
  pages: WorkspacePageController;
  drafts: WindowDrafts;
  notices: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const now = useNow(30_000);
  const listed = useDrafts(drafts, entry, channelsOf(channels, entry));
  const { view } = useAttachmentsState();
  const attachments = useAttachmentActions();
  // The bin pressed had the focus: it goes to the row that takes its place, never to that row's
  // bin, which a key held down would press too; else to the title.
  const deletedAt = useRef<number | null>(null);
  useLayoutEffect(() => {
    const index = deletedAt.current;
    if (index === null) {
      return;
    }
    deletedAt.current = null;
    const rows = list.current?.querySelectorAll<HTMLElement>("[data-draft]") ?? [];
    (rows[Math.min(index, rows.length - 1)] ?? heading.current)?.focus();
  });
  const filesOf = (draft: ListedDraft) => draftAttachmentsOf(view, draft.box)?.attachments ?? [];
  const open = (draft: ListedDraft) => {
    drafts.wantFocus(draftKeyOf(draft.box));
    pages.openDraft(draft.box);
  };
  const remove = (draft: ListedDraft, index: number) => {
    deletedAt.current = index;
    const files = filesOf(draft);
    void drafts.remove(draft).then((isDeleted) => {
      // Its files are part of it: left in the box, they would go out with the next message. They
      // go last: a message still waiting for them ends then, and its words are deleted by now.
      // One that reads otherwise by now stays, with its files.
      for (const { id } of isDeleted ? files : []) {
        void attachments.remove(draft.box, id);
      }
    });
  };
  return (
    // `ph-no-capture`: drafts never reach session replay (`lib/analytics.ts`).
    <main aria-label="Drafts" className="ph-no-capture flex min-w-0 flex-1 flex-col bg-background">
      <PageHeader
        title="Drafts"
        heading={
          <>
            <h1 ref={heading} tabIndex={-1} className="text-base font-semibold outline-hidden">
              Drafts
            </h1>
            <p className="truncate text-detail text-muted-foreground">Only you can see this</p>
          </>
        }
      />
      <div className="flex flex-col gap-2 px-6 pt-3 empty:hidden">{notices}</div>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-5 pb-16">
        {listed.length === 0 ? (
          <div className="flex flex-col gap-1 py-16 text-center">
            <p className="text-sm font-medium">No drafts</p>
            <p className="text-detail text-muted-foreground">
              What you start to write and don’t send shows here.
            </p>
          </div>
        ) : (
          <ul
            ref={list}
            aria-label="Drafts"
            className="mx-auto flex w-full max-w-[760px] flex-col divide-y divide-border border-b"
          >
            {listed.map((draft, index) => (
              <DraftRow
                key={draftKeyOf(draft.box)}
                draft={draft}
                viewerId={entry.accountId}
                fileCount={filesOf(draft).length}
                now={now}
                onOpen={() => open(draft)}
                onDelete={() => remove(draft, index)}
              />
            ))}
          </ul>
        )}
      </div>
    </main>
  );
}

/** Where a draft is, as a picture: the channel's mark, or the person's initial. */
function DraftPlaceMark({ draft, viewerId }: { draft: ListedDraft; viewerId: string }) {
  const { channel } = draft;
  if (!isConversation(channel)) {
    return (
      <span
        aria-hidden="true"
        className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-detail font-semibold [&_svg]:size-3.5"
      >
        {channel.visibility === "private" ? <LockIcon /> : "#"}
      </span>
    );
  }
  const { others, slackPeople } = conversationParticipants(channel, viewerId);
  const first = others[0] ?? null;
  const slackPerson = slackPeople[0] ?? null;
  return (
    <InitialAvatar
      userId={channel.conversation.isNotes ? viewerId : (first?.userId ?? slackPerson?.id ?? null)}
      name={first?.name ?? slackPerson?.name ?? placeName(channel, viewerId)}
    />
  );
}

/** One draft: where it is and when it changed, its words on one line, and the bin. */
function DraftRow({
  draft,
  viewerId,
  fileCount,
  now,
  onOpen,
  onDelete,
}: {
  draft: ListedDraft;
  viewerId: string;
  fileCount: number;
  now: number;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const { channel } = draft;
  const name = isConversation(channel) ? placeName(channel, viewerId) : channel.name;
  const meta = [
    ...(draft.box.parentMessageId === null ? [] : ["reply in a thread"]),
    relativeTime(Date.parse(draft.changedAt), now),
    ...(fileCount === 0 ? [] : [filesWords(fileCount)]),
  ];
  return (
    <li className="group/draft relative py-1">
      <button
        type="button"
        data-draft=""
        onClick={onOpen}
        className={cn(
          "-mx-3 grid w-[calc(100%+1.5rem)] grid-cols-[2rem_minmax(0,1fr)] gap-x-3 rounded-md py-3 pr-14 pl-3 text-left hover:bg-accent",
          "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        )}
      >
        <DraftPlaceMark draft={draft} viewerId={viewerId} />
        <span className="flex min-w-0 flex-col gap-[3px]">
          <span className="truncate text-detail text-muted-foreground">
            <span className="font-semibold text-foreground">{name}</span>
            {!isConversation(channel) && channel.visibility === "private" ? (
              <span className="sr-only">, private</span>
            ) : null}
            {meta.map((each) => ` · ${each}`).join("")}
          </span>
          <span className="truncate text-message">{draftLine(draft.text)}</span>
        </span>
      </button>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              // With its words: a channel and each of its threads may have one.
              aria-label={`Delete the draft in ${placeName(channel, viewerId)}: ${draftLine(draft.text)}`}
              className="absolute top-1/2 right-0 -translate-y-1/2 text-muted-foreground"
              onClick={onDelete}
            />
          }
        >
          <Trash2Icon aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="bottom">Delete</TooltipContent>
      </Tooltip>
    </li>
  );
}

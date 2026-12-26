import { AlarmClockIcon, CheckIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import type { SavedItemAnswer, SavedItemUpdate } from "../../savedItemsIpc.ts";
import { threadLatestReplyLine, threadParentLine, threadPlaceOf } from "../lib/followedThreads.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import {
  docCommentLine,
  docCommentTagWords,
  docPublicLinkLine,
  type InboxDocCommentEntry,
  type InboxDocPublicLinkEntry,
  type InboxMentionEntry,
  type InboxMessageEntry,
  type InboxReactionEntry,
  type InboxSavedReminderEntry,
  type InboxThreadEntry,
  isInboxItem,
  mentionBadgeWords,
  reactedMessageLine,
  reactorsLine,
  writtenLine,
} from "../lib/inboxItems.ts";
import { usePressInPlace } from "../lib/pressInPlace.ts";
import { snoozedReminder } from "../lib/reminders.ts";
import { repliesCount } from "../lib/threads.ts";
import type { InboxEntry } from "../lib/useInbox.ts";
import { cn } from "../lib/utils.ts";
import { DirectoryCard, DirectoryCardTop } from "./paged-directory.tsx";
import { ReactionFace } from "./custom-emoji.tsx";
import { ReplierAvatar } from "./slack-profile.tsx";
import { AvatarGroup } from "./ui/avatar.tsx";
import { Button } from "./ui/button.tsx";

/**
 * One Inbox item, as a card in the list: where it is, what kind it is and
 * when, then who and what. Unread, a clay dot leads it and the writer is
 * semibold. The card picked is drawn as `DirectoryCard` says.
 */
export function InboxCard({
  item,
  viewerId,
  current,
  now,
  onOpen,
  onUpdateSaved,
}: {
  item: InboxEntry;
  viewerId: string;
  current: boolean;
  now: number;
  onOpen: () => void;
  /** Completes or snoozes the saved message of a reminder; answers once the list has it. */
  onUpdateSaved: (savedItemId: string, update: SavedItemUpdate) => Promise<SavedItemAnswer>;
}) {
  return (
    <DirectoryCard
      current={current}
      onOpen={onOpen}
      actions={
        isInboxItem(item, "InboxSavedReminder") ? (
          <ReminderActions
            writer={writtenLine(item, viewerId).writer}
            onUpdate={(update) => onUpdateSaved(item.savedItemId, update)}
          />
        ) : undefined
      }
      data-inbox-item={item.itemKey}
      data-unread={item.isUnread ? "" : undefined}
    >
      {isInboxItem(item, "InboxMention") || isInboxItem(item, "InboxSavedReminder") ? (
        <WrittenCard item={item} viewerId={viewerId} now={now} />
      ) : isInboxItem(item, "InboxThread") ? (
        <ThreadCard item={item} viewerId={viewerId} now={now} />
      ) : isInboxItem(item, "InboxDocComment") ? (
        <DocCommentCard item={item} viewerId={viewerId} now={now} />
      ) : isInboxItem(item, "InboxDocPublicLink") ? (
        <DocPublicLinkCard item={item} viewerId={viewerId} now={now} />
      ) : (
        <ReactionCard item={item} viewerId={viewerId} now={now} />
      )}
    </DirectoryCard>
  );
}

/** The card's first line: unread dot, where it is, its kind's tag, and when. */
function CardTop({
  item,
  viewerId,
  now,
  tag,
}: {
  item: InboxMessageEntry;
  viewerId: string;
  now: number;
  tag: string | null;
}) {
  return (
    <DirectoryCardTop
      place={threadPlaceOf(item, viewerId)}
      unread={item.isUnread}
      timestamp={item.activityAt}
      now={now}
      tag={tag}
    />
  );
}

/** A line led by its writer's small avatar, their name, then what they wrote. */
function WriterLine({
  avatar,
  writer,
  text,
  quiet,
  unread,
  sentence = false,
}: {
  avatar: ReactNode;
  writer: string;
  text: string;
  quiet: boolean;
  unread: boolean;
  /** `text` goes on from `writer` as one sentence ("Grace turned on…"), not what they wrote. */
  sentence?: boolean;
}) {
  return (
    <span className="flex items-start gap-1.5">
      <span className="mt-px shrink-0">{avatar}</span>
      <span className="line-clamp-2 min-w-0 text-detail break-words">
        <span className={unread ? "font-semibold" : "font-medium"}>{writer}</span>
        {sentence ? null : <span className="sr-only">:</span>}{" "}
        <span className={quiet ? "text-muted-foreground" : undefined}>{text}</span>
      </span>
    </span>
  );
}

/** The avatar of a member, of someone only in Slack, or "?" for a deleted account. */
function AuthorAvatar({
  author,
  slackAuthor,
}: {
  author: InboxMentionEntry["author"];
  slackAuthor: InboxMentionEntry["slackAuthor"];
}) {
  if (author !== null) {
    return <ReplierAvatar replier={{ userId: author.userId, name: author.name }} />;
  }
  if (slackAuthor !== null) {
    return (
      <ReplierAvatar
        replier={{
          userId: `slack:${slackAuthor.slackPersonId}`,
          name: slackAuthor.name,
          hasPicture: slackAuthor.hasPicture,
        }}
      />
    );
  }
  return <ReplierAvatar replier={{ userId: "", name: null }} />;
}

/** A message someone wrote: a mention of the person, or one they saved whose reminder fired. */
function WrittenCard({
  item,
  viewerId,
  now,
}: {
  item: InboxMentionEntry | InboxSavedReminderEntry;
  viewerId: string;
  now: number;
}) {
  const line = writtenLine(item, viewerId);
  return (
    <>
      <CardTop
        item={item}
        viewerId={viewerId}
        now={now}
        tag={isInboxItem(item, "InboxMention") ? mentionBadgeWords[item.mentionKind] : "Reminder"}
      />
      <WriterLine
        avatar={<AuthorAvatar author={item.author} slackAuthor={item.slackAuthor} />}
        writer={line.writer}
        text={line.text}
        quiet={line.quiet}
        unread={item.isUnread}
      />
      {item.parentMessageId === null ? null : (
        <span className="text-xs text-muted-foreground">In a thread</span>
      )}
    </>
  );
}

/**
 * Complete and Snooze 1h at the foot of a reminder's card, which either
 * takes off the list; a refusal says why there.
 */
function ReminderActions({
  writer,
  onUpdate,
}: {
  writer: string;
  onUpdate: (update: SavedItemUpdate) => Promise<SavedItemAnswer>;
}) {
  const box = useRef<HTMLDivElement>(null);
  usePressInPlace(box);
  const [problem, setProblem] = useState<string | null>(null);
  const update = async (change: SavedItemUpdate) => {
    setProblem(null);
    const answer = await onUpdate(change);
    if (!answer.ok) {
      setProblem(answer.message);
    }
  };
  const whose = writer === "You" ? "your message" : `${writer}'s message`;
  return (
    <div ref={box} className="flex w-fit flex-wrap items-center gap-1 text-muted-foreground">
      <Button
        variant="ghost"
        size="sm"
        aria-label={`Complete ${whose}`}
        pendingAnnouncement="Completing"
        onClick={() => update({ status: "completed" })}
      >
        <CheckIcon aria-hidden="true" />
        Complete
      </Button>
      <Button
        variant="ghost"
        size="sm"
        aria-label={`Snooze 1h, ${whose}`}
        pendingAnnouncement="Snoozing"
        onClick={() => update({ remindAt: snoozedReminder() })}
      >
        <AlarmClockIcon aria-hidden="true" />
        Snooze 1h
      </Button>
      {problem === null ? null : (
        <p role="alert" className="px-1.5 text-xs">
          {problem}
        </p>
      )}
    </div>
  );
}

function ThreadCard({
  item,
  viewerId,
  now,
}: {
  item: InboxThreadEntry;
  viewerId: string;
  now: number;
}) {
  const parent = threadParentLine(item, viewerId);
  const latest = threadLatestReplyLine(item, viewerId);
  const reply = item.latestReply;
  return (
    <>
      <CardTop item={item} viewerId={viewerId} now={now} tag="Thread" />
      <span className="line-clamp-1 text-xs break-words text-muted-foreground">
        <span className="sr-only">Replied in thread to </span>
        <span className="font-medium">{parent.writer}:</span> {parent.text}
      </span>
      {latest === null || reply === null ? null : (
        <WriterLine
          avatar={<AuthorAvatar author={reply.author} slackAuthor={reply.slackAuthor} />}
          writer={latest.writer}
          text={latest.text}
          quiet={latest.quiet}
          unread={item.isUnread}
        />
      )}
      <span className="flex items-center gap-2 pt-0.5">
        {item.recentRepliers.length === 0 ? null : (
          <AvatarGroup aria-hidden="true" className="-space-x-1.5">
            {item.recentRepliers.map((replier) => (
              <ReplierAvatar key={replier.userId} replier={replier} />
            ))}
          </AvatarGroup>
        )}
        <span className="text-xs font-medium text-muted-foreground">
          <span className="sr-only">, </span>
          {repliesCount(item.replyCount)}
        </span>
      </span>
    </>
  );
}

/**
 * A comment on a doc that concerns the person: the doc, why (a mention, a
 * comment on their doc, a reply), the text it is on, then who wrote the
 * newest of it and its start, and how many replies it has.
 */
function DocCommentCard({
  item,
  viewerId,
  now,
}: {
  item: InboxDocCommentEntry;
  viewerId: string;
  now: number;
}) {
  const line = docCommentLine(item, viewerId);
  return (
    <>
      <DirectoryCardTop
        place={{ kind: "doc", title: docTitleOf(item.docTitle) }}
        unread={item.isUnread}
        timestamp={item.activityAt}
        now={now}
        tag={docCommentTagWords[item.reason]}
      />
      {item.quote === "" ? null : (
        <span className="flex gap-1.5" data-doc-comment-quote="">
          <span aria-hidden="true" className="w-0.5 shrink-0 rounded-full bg-border" />
          <span className="line-clamp-1 min-w-0 text-xs break-words text-muted-foreground">
            <span className="sr-only">On: </span>
            {item.quote}
          </span>
        </span>
      )}
      <WriterLine
        avatar={<ReplierAvatar replier={{ userId: item.author.userId, name: item.author.name }} />}
        writer={line.writer}
        text={line.text}
        quiet={false}
        unread={item.isUnread}
      />
      {item.replyCount > 0 ? (
        <span className="text-xs font-medium text-muted-foreground">
          <span className="sr-only">, </span>
          {repliesCount(item.replyCount)}
        </span>
      ) : null}
    </>
  );
}

/**
 * Someone else turned on the public link of the person's own doc: the
 * doc, then who did it, as one sentence. Opening it opens the doc.
 */
function DocPublicLinkCard({
  item,
  viewerId,
  now,
}: {
  item: InboxDocPublicLinkEntry;
  viewerId: string;
  now: number;
}) {
  const line = docPublicLinkLine(item, viewerId);
  return (
    <>
      <DirectoryCardTop
        place={{ kind: "doc", title: docTitleOf(item.docTitle) }}
        unread={item.isUnread}
        timestamp={item.activityAt}
        now={now}
        tag="Public link"
      />
      <WriterLine
        avatar={
          <ReplierAvatar replier={{ userId: item.enabledBy.userId, name: item.enabledBy.name }} />
        }
        writer={line.writer}
        text={line.text}
        quiet={false}
        unread={item.isUnread}
        sentence
      />
    </>
  );
}

function ReactionCard({
  item,
  viewerId,
  now,
}: {
  item: InboxReactionEntry;
  viewerId: string;
  now: number;
}) {
  const message = reactedMessageLine(item);
  return (
    <>
      <CardTop item={item} viewerId={viewerId} now={now} tag={null} />
      <span className="flex flex-wrap items-center gap-1.5">
        <span className="flex flex-wrap items-center gap-1" data-reaction-emojis="">
          {item.emojis.map((each) => (
            <span
              key={each.emoji}
              className="inline-flex h-5 items-center gap-1 rounded-full border border-border bg-muted px-1.5 text-xs"
            >
              <ReactionFace emoji={each.emoji} />
              {each.count > 1 ? (
                <span className="text-xs font-medium text-muted-foreground">{each.count}</span>
              ) : null}
            </span>
          ))}
        </span>
        <span className={cn("text-detail", item.isUnread ? "font-semibold" : "font-medium")}>
          <span className="sr-only">, </span>
          {reactorsLine(item)}
        </span>
      </span>
      <span className="line-clamp-2 text-xs break-words text-muted-foreground">
        To your message: {message.text}
      </span>
    </>
  );
}

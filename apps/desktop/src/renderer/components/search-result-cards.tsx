import { formatFileSize } from "@zeke/shared/fileSizes";
import {
  highlightSegments,
  type SearchFileType,
  type SearchTextParts,
} from "@zeke/shared/searchQuery";
import { FileTextIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { SearchHitEncoded } from "../../searchIpc.ts";
import { formatDay } from "../lib/days.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import { threadPlaceOf, writerOf } from "../lib/followedThreads.ts";
import { type NamedPerson, plainExcerpt } from "../lib/mentions.ts";
import { shortRelativeTime } from "../lib/relativeTime.ts";
import { roleName } from "../lib/roles.ts";
import { fileBadgeOf, filesWords, membersWords, repliesWords } from "../lib/searchResults.ts";
import { ChannelMark } from "./channels.tsx";
import { Highlighted } from "./highlighted-text.tsx";
import { PlaceLabel } from "./paged-directory.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { ReplierAvatar } from "./slack-profile.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";

/**
 * The cards of the search results, one per hit: a message (where, when,
 * who, its excerpt with the words found marked, and Jump), a file (its
 * type's tile, name, size, who sent it where, and Jump to its message), a
 * doc (its title, who it is shared with, its owner, when edited, and the
 * text found; opens it in Docs), a channel and a person (each a row to
 * open). Every highlight is React
 * text in `<mark>` (`Highlighted`), never HTML.
 */

type HitOf<Tag extends SearchHitEncoded["_tag"]> = Extract<SearchHitEncoded, { _tag: Tag }>;
export type MessageHit = HitOf<"SearchMessageHit">;
export type FileHit = HitOf<"SearchFileHit">;
export type DocHit = HitOf<"SearchDocHit">;
export type ChannelHit = HitOf<"SearchChannelHit">;
export type PersonHit = HitOf<"SearchPersonHit">;

/** Whether `hit` is of the kind `tag`, as Effect's `Predicate.isTagged` without Effect. */
export const isHit = <Tag extends SearchHitEncoded["_tag"]>(
  hit: SearchHitEncoded,
  tag: Tag,
): hit is HitOf<Tag> => hit["_tag"] === tag;

/** The marks of the results: a calm tint, in both themes. */
const markClass = "rounded-[3px] bg-clay/20 px-px font-semibold text-foreground";

/** What every card needs beside its hit. */
export interface CardContext {
  readonly viewerId: string;
  /** The free text's words and phrases, to mark. */
  readonly parts: SearchTextParts;
  /** Epoch milliseconds, for "3d". */
  readonly now: number;
  /** Names for mention tokens in excerpts. */
  readonly people: ReadonlyArray<NamedPerson>;
}

const cardClass = "flex flex-col gap-2 rounded-lg border border-border bg-background px-4 py-3";

/** The card's first line: where, and when. */
function WhereAndWhen({
  hit,
  context,
  after,
}: {
  hit: MessageHit | FileHit;
  context: CardContext;
  after?: ReactNode;
}) {
  const at = Date.parse(hit.createdAt);
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-[11.5px]/4 text-muted-foreground">
      <PlaceLabel place={threadPlaceOf(hit, context.viewerId)} />
      {after}
      {Number.isNaN(at) ? null : (
        <time dateTime={hit.createdAt} title={formatDay(hit.createdAt)} className="shrink-0">
          <span className="sr-only">, </span>
          {shortRelativeTime(at, context.now)}
        </time>
      )}
    </span>
  );
}

/** The avatar of a member, of someone only in Slack, or "?" for a deleted account. */
function AuthorAvatar({ hit }: { hit: MessageHit | FileHit }) {
  const { author, slackAuthor } = hit;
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

/** "Jump ↗", the arrow for the eye only. */
function JumpButton({ words, onJump }: { words: string; onJump: () => void }) {
  return (
    <Button variant="outline" size="md" className="shrink-0 rounded-md text-xs/4" onClick={onJump}>
      {words}
      <span aria-hidden="true">↗</span>
    </Button>
  );
}

export function MessageCard({
  hit,
  context,
  onJump,
}: {
  hit: MessageHit;
  context: CardContext;
  onJump: () => void;
}) {
  const excerpt = plainExcerpt(hit.excerpt, context.people);
  const isReply = hit.parentMessageId !== null;
  return (
    <article data-search-hit="message" className={cardClass}>
      <WhereAndWhen hit={hit} context={context} />
      <div className="flex items-start gap-2">
        <span className="mt-px shrink-0">
          <AuthorAvatar hit={hit} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-[13px]/[18px] font-medium">
            {writerOf(hit.author, hit.slackAuthor, context.viewerId)}
          </span>
          <p className="text-[13px]/[18px] break-words whitespace-pre-wrap">
            {hit.excerptCutBefore ? "…" : null}
            <Highlighted
              segments={highlightSegments(excerpt, context.parts)}
              markClassName={markClass}
            />
            {hit.excerptCut ? "…" : null}
          </p>
        </div>
      </div>
      <div className="flex items-center gap-3 text-xs/4 text-muted-foreground">
        {isReply ? <span>Thread reply</span> : null}
        {!isReply && hit.replyCount > 0 ? <span>{repliesWords(hit.replyCount)}</span> : null}
        {hit.fileCount > 0 ? <span>{filesWords(hit.fileCount)}</span> : null}
        <span className="flex-1" />
        <JumpButton words={isReply ? "Jump to thread" : "Jump"} onJump={onJump} />
      </div>
    </article>
  );
}

/** A file's type as letters in a small tile: `PDF`, `PNG`, `MP4`. */
function FileTypeTile({ name, fileType }: { name: string; fileType: SearchFileType }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-9 shrink-0 items-center justify-center rounded-md border border-border bg-muted font-mono text-[10px]/3 font-semibold text-muted-foreground"
    >
      {fileBadgeOf(name, fileType)}
    </span>
  );
}

export function FileCard({
  hit,
  context,
  onJump,
}: {
  hit: FileHit;
  context: CardContext;
  onJump: () => void;
}) {
  return (
    <article data-search-hit="file" className={cardClass}>
      <div className="flex items-center gap-3">
        <FileTypeTile name={hit.name} fileType={hit.fileType} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span title={hit.name} className="truncate text-[13px]/[18px] font-medium">
            <Highlighted
              segments={highlightSegments(hit.name, context.parts)}
              markClassName={markClass}
            />
          </span>
          <span className="truncate text-xs/4 text-muted-foreground">
            {formatFileSize(hit.size)} · {writerOf(hit.author, hit.slackAuthor, context.viewerId)}
          </span>
        </div>
        <JumpButton
          words={hit.parentMessageId === null ? "Jump to message" : "Jump to thread"}
          onJump={onJump}
        />
      </div>
      <WhereAndWhen hit={hit} context={context} />
    </article>
  );
}

/**
 * Who a doc found is shared with, in a few words: "Private" (only its
 * owner, or people by name), the channels named ("#design, #eng"), or
 * "Shared".
 */
export function docAudienceWords(hit: DocHit): string {
  if (!hit.isShared) {
    return "Private";
  }
  return hit.sharedChannelNames.length === 0
    ? "Shared"
    : hit.sharedChannelNames.map((name) => `#${name}`).join(", ");
}

/** A doc found: one button, opening it in Docs. */
export function DocCard({
  hit,
  context,
  onOpen,
}: {
  hit: DocHit;
  context: CardContext;
  onOpen: () => void;
}) {
  const title = docTitleOf(hit.title);
  const edited = Date.parse(hit.editedAt);
  return (
    <button
      type="button"
      data-search-hit="doc"
      onClick={onOpen}
      className="flex w-full flex-col gap-1.5 rounded-lg border border-border bg-background px-4 py-3 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <span className="flex min-w-0 items-center gap-2">
        <FileTextIcon
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
          strokeWidth={1.9}
        />
        <span className="min-w-0 flex-1 truncate text-[13px]/[18px] font-medium">
          <span className="sr-only">Doc </span>
          <Highlighted
            segments={highlightSegments(title, context.parts)}
            markClassName={markClass}
          />
        </span>
      </span>
      <span
        data-doc-meta=""
        className="flex min-w-0 items-center gap-1.5 text-[11.5px]/4 text-muted-foreground"
      >
        <span className="min-w-0 truncate">
          <span className="sr-only">, </span>
          {docAudienceWords(hit)}
        </span>
        <span aria-hidden="true">·</span>
        <span className="shrink-0">
          <span className="sr-only">, owner </span>
          {hit.isOwner ? "You" : hit.ownerName}
        </span>
        {Number.isNaN(edited) ? null : (
          <>
            <span aria-hidden="true">·</span>
            <time dateTime={hit.editedAt} title={formatDay(hit.editedAt)} className="shrink-0">
              <span className="sr-only">, edited </span>
              {shortRelativeTime(edited, context.now)}
            </time>
          </>
        )}
      </span>
      {hit.excerpt === "" ? null : (
        <span className="line-clamp-2 text-[13px]/[18px] break-words text-foreground">
          <span className="sr-only">, </span>
          {hit.excerptCutBefore ? "…" : null}
          <Highlighted
            segments={highlightSegments(hit.excerpt, context.parts)}
            markClassName={markClass}
          />
          {hit.excerptCut ? "…" : null}
        </span>
      )}
    </button>
  );
}

export function ChannelRow({
  hit,
  context,
  onOpen,
}: {
  hit: ChannelHit;
  context: CardContext;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      data-search-hit="channel"
      onClick={onOpen}
      className="flex w-full items-center gap-2 rounded-lg border border-border bg-background px-4 py-3 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <ChannelMark visibility={hit.visibility} className="w-[18px]" />
      <span className="min-w-0 flex-1 truncate text-[13px]/[18px] font-medium">
        <Highlighted
          segments={highlightSegments(hit.name, context.parts)}
          markClassName={markClass}
        />
        {hit.visibility === "private" ? <span className="sr-only">, private</span> : null}
      </span>
      <span className="shrink-0 text-xs/4 text-muted-foreground">
        <span className="sr-only">, </span>
        {membersWords(hit.memberCount)}
      </span>
      {hit.isMember ? (
        <Badge variant="tag">
          <span className="sr-only">, </span>Joined
        </Badge>
      ) : null}
    </button>
  );
}

export function PersonRow({
  hit,
  context,
  disabled,
  pending = false,
  onOpen,
}: {
  hit: PersonHit;
  context: CardContext;
  /** Nobody to message, or a conversation already starting: the row says who they are, and opens nothing. */
  disabled: boolean;
  /** The conversation with them is starting. */
  pending?: boolean;
  onOpen: () => void;
}) {
  const role = hit.role === "member" ? null : roleName[hit.role];
  return (
    <button
      type="button"
      data-search-hit="person"
      aria-disabled={disabled ? true : undefined}
      aria-busy={pending ? true : undefined}
      onClick={() => {
        if (!disabled) onOpen();
      }}
      className="flex w-full items-center gap-2.5 rounded-lg border border-border bg-background px-4 py-3 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-disabled:cursor-default aria-disabled:hover:bg-background"
    >
      <InitialAvatar userId={hit.userId} name={hit.name} size="row" />
      <span className="min-w-0 flex-1 truncate text-[13px]/[18px] font-medium">
        <Highlighted
          segments={highlightSegments(hit.name, context.parts)}
          markClassName={markClass}
        />
        {hit.isSelf ? <span className="font-normal text-muted-foreground"> (you)</span> : null}
      </span>
      {role === null ? null : (
        <Badge variant="tag">
          <span className="sr-only">, </span>
          {role}
        </Badge>
      )}
    </button>
  );
}

import type { ParsedSearchQuery } from "@zeke/shared/searchQuery";
import { type ReactNode, useState } from "react";
import type { SearchHitEncoded } from "../../searchIpc.ts";
import { isConversation, otherOfOneToOne } from "../lib/conversations.ts";
import { rememberDeckSearchHit } from "../lib/deckSearchHit.ts";
import {
  personDetailOf,
  recoveryActionsOf,
  type SearchControls,
  type SearchFilterKey,
  type SearchPersonName,
  type SearchPlan,
} from "../lib/searchResults.ts";
import type { ChannelEntry, WorkspaceChannels } from "../lib/useChannels.ts";
import type { WorkspaceSearch } from "../lib/useWorkspaceSearch.ts";
import type { SearchOpening, WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import {
  type CardContext,
  ChannelRow,
  DocCard,
  FileCard,
  type FileHit,
  isHit,
  MessageCard,
  type MessageHit,
  type PersonHit,
  PersonRow,
} from "./search-result-cards.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { Button } from "./ui/button.tsx";

/** The people the person may message, once asked for. */
type Candidates = WorkspaceChannels["candidates"];

/** Who in People can be messaged, starting the conversation, and whose is starting. */
interface MessagePerson {
  readonly canMessage: (hit: PersonHit) => boolean;
  readonly start: (hit: PersonHit) => void;
  readonly startingUserId: string | null;
}

/**
 * What the search results page shows under its tabs: a calm prompt with
 * nothing to search for, a wait while filters resolve or results load, a
 * filter that names nothing (with the one click that removes it), an
 * `in:` the public channels could not be loaded to check (Try again), a
 * `from:` more than one person answers to (one button each, to choose), a
 * problem with Try again, no results (with a click out of each filter),
 * or the hits, with "Load more" while the server has more.
 */
export function SearchResultsBody({
  entry,
  pages,
  known,
  messageable,
  query,
  controls,
  plan,
  search,
  onOpenDoc,
  context,
  onRemoveFilter,
  onRetryChannels,
  onPickAuthor,
  onResetType,
  onSearchMessages,
}: {
  entry: AccountWorkspace;
  pages: WorkspacePageController;
  /** The workspace's joined channels and conversations. */
  known: ReadonlyArray<ChannelEntry>;
  /** The people the person may message, as far as the window knows. */
  messageable: Candidates;
  query: ParsedSearchQuery;
  controls: SearchControls;
  plan: SearchPlan;
  search: WorkspaceSearch;
  /** Opens a doc found in Docs. */
  onOpenDoc: (docId: string) => void;
  context: CardContext;
  onRemoveFilter: (key: SearchFilterKey) => void;
  /** Loads the public channels again, for an `in:` they could not be loaded to check. */
  onRetryChannels: () => void;
  /** Searches messages from one of the people a `from:` name answers to, by id. */
  onPickAuthor: (person: SearchPersonName) => void;
  onResetType: () => void;
  onSearchMessages: () => void;
}) {
  const messagePerson = useMessageFromPeople(entry, pages, known, messageable);
  if (plan.kind === "empty") {
    return controls.tab === "docs" ? (
      <Calm title={`Search ${entry.workspace.name}`}>
        <p>
          Find docs you can open by their title or text. Narrow with <Code>in:#channel</Code> for
          docs shared there, or <Code>from:@person</Code> for docs they own.
        </p>
      </Calm>
    ) : (
      <Calm title={`Search ${entry.workspace.name}`}>
        <p>
          Find messages and files in the channels and conversations you can read. Narrow with{" "}
          <Code>in:#channel</Code>, <Code>from:@person</Code>, <Code>has:file</Code> or{" "}
          <Code>has:link</Code>, or pick a filter above.
        </p>
      </Calm>
    );
  }
  if (plan.kind === "pending") {
    return (
      <Calm>
        <p role="status">Looking up your filters…</p>
      </Calm>
    );
  }
  if (plan.kind === "unresolved") {
    return (
      <Calm title="No results">
        <p>
          {plan.filter === "in"
            ? "No channel or conversation you can read has that name."
            : "Nobody in this workspace has that name."}
        </p>
        <Button variant="outline" size="md" onClick={() => onRemoveFilter(plan.filter)}>
          Remove {plan.label} filter
        </Button>
      </Calm>
    );
  }
  if (plan.kind === "channels-unreachable") {
    return (
      <Calm title="Search did not start">
        <p role="alert">Zeke could not load the public channels to find {plan.label}.</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="outline" size="md" onClick={onRetryChannels}>
            Try again
          </Button>
          <Button variant="outline" size="md" onClick={() => onRemoveFilter("in")}>
            Remove {plan.label} filter
          </Button>
        </div>
      </Calm>
    );
  }
  if (plan.kind === "ambiguous-author") {
    return (
      <Calm title={`Multiple people match “${plan.name}”`}>
        <p>Choose who to search messages from.</p>
        <ul aria-label="People who match" className="flex w-full flex-col gap-1.5">
          {plan.matches.map((person) => {
            const detail = personDetailOf(person, plan.matches);
            return (
              <li key={person.userId}>
                <Button
                  variant="outline"
                  size="md"
                  aria-label={
                    detail === null
                      ? `Search from ${person.name}`
                      : `Search from ${person.name}, ${detail}`
                  }
                  onClick={() => onPickAuthor(person)}
                  className="h-auto w-full justify-start gap-2.5 py-1.5 text-left"
                >
                  <InitialAvatar userId={person.userId} name={person.name} size="row" />
                  <span className="min-w-0 flex-1 truncate text-foreground">{person.name}</span>
                  {detail === null ? null : (
                    <span className="max-w-48 shrink-0 truncate text-xs/4 text-muted-foreground">
                      {detail}
                    </span>
                  )}
                </Button>
              </li>
            );
          })}
        </ul>
        <Button variant="ghost" size="md" onClick={() => onRemoveFilter("from")}>
          Remove {plan.label} filter
        </Button>
      </Calm>
    );
  }
  const { state } = search;
  if (state.status === "idle" || state.status === "loading") {
    return (
      <Calm>
        <p role="status">Searching…</p>
      </Calm>
    );
  }
  if (state.status === "error") {
    return (
      <Calm title="Search did not finish">
        <p role="alert">{state.message}</p>
        <Button variant="outline" size="md" onClick={search.retry}>
          Try again
        </Button>
      </Calm>
    );
  }
  if (state.hits.length === 0) {
    const text = query.text.trim();
    return (
      <Calm title={text === "" ? "No results" : `No results for “${text}”`}>
        <p>Try other words, or fewer filters.</p>
        <div className="flex flex-wrap justify-center gap-2">
          {recoveryActionsOf(query, controls).map((action) => (
            <Button
              key={action.label}
              variant="outline"
              size="md"
              onClick={() => {
                if (action.kind === "remove") onRemoveFilter(action.filter);
                else if (action.kind === "reset-type") onResetType();
                else onSearchMessages();
              }}
            >
              {action.label}
            </Button>
          ))}
        </div>
      </Calm>
    );
  }
  return (
    <div className="flex flex-col gap-2 px-6 py-4">
      <ul aria-label="Results" className="flex flex-col gap-2">
        {state.hits.map((hit) => (
          <li key={hitKeyOf(hit)}>
            <HitCard
              hit={hit}
              context={context}
              onOpen={pages.openSearchResult}
              onOpenDoc={onOpenDoc}
              messagePerson={messagePerson}
            />
          </li>
        ))}
      </ul>
      {state.nextCursor === null ? null : (
        <div className="flex justify-center pt-2">
          <Button
            variant="outline"
            size="md"
            disabled={state.loadingMore}
            onClick={search.loadMore}
          >
            {state.loadingMore ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}
      {state.moreError === null ? null : (
        <p role="alert" className="text-center text-xs/4 text-muted-foreground">
          {state.moreError}
        </p>
      )}
    </div>
  );
}

/** A hit's key in the list: its file, message, doc, channel or person. */
const hitKeyOf = (hit: SearchHitEncoded) =>
  isHit(hit, "SearchFileHit")
    ? hit.fileId
    : isHit(hit, "SearchMessageHit")
      ? hit.messageId
      : isHit(hit, "SearchDocHit")
        ? hit.docId
        : isHit(hit, "SearchChannelHit")
          ? hit.channelId
          : hit.userId;

/** Where a message or file hit opens: its message, in its thread or main list. */
const openingOf = (hit: MessageHit | FileHit): SearchOpening => ({
  target: {
    channelId: hit.channelId,
    parentMessageId: hit.parentMessageId,
    messageId: hit.messageId,
  },
  isConversation: hit.channelKind === "conversation",
});

/** One hit's card or row, by its kind. */
function HitCard({
  hit,
  context,
  onOpen,
  onOpenDoc,
  messagePerson,
}: {
  hit: SearchHitEncoded;
  context: CardContext;
  onOpen: (opening: SearchOpening) => void;
  onOpenDoc: (docId: string) => void;
  messagePerson: MessagePerson;
}) {
  if (isHit(hit, "SearchMessageHit")) {
    return <MessageCard hit={hit} context={context} onJump={() => onOpen(openingOf(hit))} />;
  }
  if (isHit(hit, "SearchFileHit")) {
    return <FileCard hit={hit} context={context} onJump={() => onOpen(openingOf(hit))} />;
  }
  if (isHit(hit, "SearchDocHit")) {
    return (
      <DocCard
        hit={hit}
        context={context}
        onOpen={() => {
          // A deck opens at the slide the hit found. Called for every doc hit
          // (not only decks) so opening another kind of doc forgets an earlier one.
          rememberDeckSearchHit(hit);
          onOpenDoc(hit.docId);
        }}
      />
    );
  }
  if (isHit(hit, "SearchChannelHit")) {
    // Joined or a public one only viewed: the main process shows either.
    return (
      <ChannelRow
        hit={hit}
        context={context}
        onOpen={() =>
          onOpen({
            target: { channelId: hit.channelId, parentMessageId: null, messageId: null },
            isConversation: false,
          })
        }
      />
    );
  }
  const starting = messagePerson.startingUserId;
  return (
    <PersonRow
      hit={hit}
      context={context}
      disabled={starting !== null || !messagePerson.canMessage(hit)}
      pending={starting === hit.userId}
      onOpen={() => messagePerson.start(hit)}
    />
  );
}

/** A centred, quiet block: a title, a line, and a way on. */
function Calm({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-10 text-center text-sm/5 text-muted-foreground">
      {title === undefined ? null : (
        <h2 className="text-sm/5 font-medium text-foreground">{title}</h2>
      )}
      <div className="flex max-w-md flex-col items-center gap-3">{children}</div>
    </div>
  );
}

function Code({ children }: { children: ReactNode }) {
  return (
    <code className="rounded-[4px] border border-border bg-muted px-1 font-mono text-[11.5px]">
      {children}
    </code>
  );
}

/**
 * Opens the one-to-one with someone found in People: the conversation
 * already there (the person's own notes for themselves), else one started
 * with them (`startSearchConversation`), only with someone the person may
 * message (the server's candidates, as the quick switcher asks). While
 * one starts, its row is busy and no other starts; a move meanwhile, Escape
 * included, wins over its late answer (`useWorkspacePage`'s picks).
 */
function useMessageFromPeople(
  entry: AccountWorkspace,
  pages: WorkspacePageController,
  known: ReadonlyArray<ChannelEntry>,
  messageable: Candidates,
): MessagePerson {
  const viewerId = entry.accountId;
  const [startingUserId, setStartingUserId] = useState<string | null>(null);
  const existingOf = (hit: PersonHit) =>
    known.find(
      (channel) =>
        isConversation(channel) &&
        (hit.isSelf
          ? channel.conversation.isNotes
          : otherOfOneToOne(channel, viewerId)?.userId === hit.userId),
    );
  const mayStart = (hit: PersonHit) =>
    !hit.isSelf &&
    (messageable === null ||
      messageable.status !== "loaded" ||
      messageable.people.some((person) => person.userId === hit.userId));
  const canMessage = (hit: PersonHit) => existingOf(hit) !== undefined || mayStart(hit);
  const start = (hit: PersonHit) => {
    if (startingUserId !== null) {
      return;
    }
    const existing = existingOf(hit);
    if (existing !== undefined) {
      pages.openSearchResult({
        target: { channelId: existing.id, parentMessageId: null, messageId: null },
        isConversation: true,
      });
      return;
    }
    if (!mayStart(hit)) {
      return;
    }
    setStartingUserId(hit.userId);
    void pages
      .startSearchConversation(hit.userId)
      .finally(() => setStartingUserId((current) => (current === hit.userId ? null : current)));
  };
  return { canMessage, start, startingUserId };
}

import type { BoardCardResult, BoardCardResults } from "@zeke/board-editor";
import { boardCardKinds } from "@zeke/board-editor/cardContents";
import type { DocKind } from "@zeke/shared";
import { filesPreviewText } from "@zeke/shared/conversationPreviews";
import { conversationTitle } from "@zeke/shared/conversationTitles";
import { plainMessageText } from "@zeke/shared/mentionClaims";
import type { DocEncoded } from "../../docsIpc.ts";
import type { SearchAnswer, SearchHitEncoded, SearchZekeApi } from "../../searchIpc.ts";
import { docTitleOf } from "./docsSidebar.ts";
import { canSearchWorkspace, matchRank } from "./quickSwitcher.ts";

/**
 * What a whiteboard's "+" finds: the workspace's docs, decks and sheets as
 * this window lists them, at once, then what the workspace's own search
 * finds in them and in messages. Only what the person may open is ever
 * listed. A whiteboard is no card.
 */

type CardKind = keyof typeof boardCardKinds;

const isCardKind = (kind: DocKind): kind is CardKind => kind !== "whiteboard";

/** A message this window has at hand: of the channel shown last. */
export interface RecentMessage {
  readonly channelId: string;
  readonly messageId: string;
  readonly author: string;
  readonly text: string;
  readonly fileCount: number;
  /** "# support", or the people of a conversation. */
  readonly place: string;
  readonly isConversation: boolean;
}

export interface BoardCardSearchSources {
  readonly docs: ReadonlyArray<DocEncoded>;
  /** Newest first (`quickSwitcherRecents.ts`). */
  readonly recentDocIds: ReadonlyArray<string>;
  /** Newest first. */
  readonly recentMessages: ReadonlyArray<RecentMessage>;
  readonly viewerId: string;
  readonly personOf: (userId: string) => string | undefined;
}

const recentDocs = 8;
const recentMessages = 3;
const matchingDocs = 8;
const hitsAsked = 10;
export const searchPauseMs = 200;

const notSearched = "Zeke could not search right now. Try again.";

const docResult = (docId: string, kind: CardKind, title: string): BoardCardResult => ({
  key: docId,
  title: docTitleOf(title),
  detail: boardCardKinds[kind],
  target: { kind, docId },
});

const messageResult = (
  { channelId, messageId, author, text, fileCount, place, isConversation }: RecentMessage,
  personOf: BoardCardSearchSources["personOf"],
): BoardCardResult => {
  const words = plainMessageText(text, personOf).replaceAll(/\s+/g, " ").trim();
  return {
    key: messageId,
    title: `${author}: ${words === "" ? filesPreviewText(fileCount) : words}`,
    detail: `Message ${isConversation ? "with" : "in"} ${place}`,
    target: { kind: "message", channelId, messageId },
  };
};

const listedResults = (
  { docs, recentDocIds, recentMessages: messages, personOf }: BoardCardSearchSources,
  query: string,
): ReadonlyArray<BoardCardResult> => {
  const recency = new Map(recentDocIds.map((id, index) => [id, index]));
  const needle = query.trim().toLowerCase();
  const found = docs
    .flatMap((doc) => {
      const kind = doc.kind ?? "doc";
      const rank = matchRank(docTitleOf(doc.title), needle);
      return !isCardKind(kind) || rank === 0
        ? []
        : [
            {
              result: docResult(doc.id, kind, doc.title),
              rank,
              recency: recency.get(doc.id) ?? Number.POSITIVE_INFINITY,
              editedAt: Date.parse(doc.editedAt),
            },
          ];
    })
    .toSorted(
      (a, b) =>
        b.rank - a.rank ||
        (a.recency === b.recency ? 0 : a.recency - b.recency) ||
        b.editedAt - a.editedAt,
    )
    .map(({ result }) => result);
  return needle === ""
    ? [
        ...found.slice(0, recentDocs),
        ...messages.slice(0, recentMessages).map((message) => messageResult(message, personOf)),
      ]
    : found.slice(0, matchingDocs);
};

const hitResults = (
  hits: ReadonlyArray<SearchHitEncoded>,
  { viewerId, personOf }: BoardCardSearchSources,
): ReadonlyArray<BoardCardResult> =>
  hits.flatMap((hit) => {
    if ("docId" in hit) {
      const kind = hit.docKind ?? "doc";
      return isCardKind(kind) ? [docResult(hit.docId, kind, hit.title)] : [];
    }
    if (!("excerpt" in hit)) return [];
    const isConversation = hit.channelName === null;
    return [
      messageResult(
        {
          channelId: hit.channelId,
          messageId: hit.messageId,
          author: hit.author?.name ?? hit.slackAuthor?.name ?? "Someone",
          text: `${hit.excerptCutBefore ? "…" : ""}${hit.excerpt}${hit.excerptCut ? "…" : ""}`,
          fileCount: hit.fileCount,
          place: isConversation
            ? conversationTitle(hit.people, viewerId, hit.slackPeople)
            : `# ${hit.channelName}`,
          isConversation,
        },
        personOf,
      ),
    ];
  });

/**
 * Finds what `query` names and tells `onFound` what is at hand at once,
 * then what the server finds. Returns what stops it: nothing is told after.
 */
export const searchBoardCards = (
  search: (options: Parameters<SearchZekeApi["searchWorkspace"]>[2]) => Promise<SearchAnswer>,
  sources: BoardCardSearchSources,
  query: string,
  onFound: (found: BoardCardResults) => void,
): (() => void) => {
  const listed = listedResults(sources, query);
  const q = query.trim();
  if (!canSearchWorkspace(q)) {
    onFound({ results: listed, isSearching: false, problem: null });
    return () => undefined;
  }
  onFound({ results: listed, isSearching: true, problem: null });
  let isStopped = false;
  const ask = (tab: "docs" | "messages") =>
    search({ q, tab, limit: hitsAsked, sort: "relevant" }).catch((): SearchAnswer => ({
      status: "error",
      message: notSearched,
    }));
  const timer = setTimeout(() => {
    void Promise.all([ask("docs"), ask("messages")]).then((answers) => {
      if (isStopped) return;
      const found = answers.flatMap((answer) =>
        answer.status === "loaded" ? hitResults(answer.results.hits, sources) : [],
      );
      const known = new Set(listed.map(({ key }) => key));
      const problem = answers.find((answer) => answer.status === "error");
      onFound({
        results: [...listed, ...found.filter(({ key }) => !known.has(key))],
        isSearching: false,
        problem: problem?.status === "error" ? problem.message : null,
      });
    });
  }, searchPauseMs);
  return () => {
    isStopped = true;
    clearTimeout(timer);
  };
};

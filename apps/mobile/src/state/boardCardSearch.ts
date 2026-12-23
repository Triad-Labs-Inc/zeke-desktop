import { boardCardKinds, type BoardCardNames, cardTitleOf } from "@zeke/board-editor/cardContents";
import { filesPreviewText } from "@zeke/shared/conversationPreviews";
import { conversationTitle } from "@zeke/shared/conversationTitles";
import type { DocKind } from "@zeke/shared/docRules";
import { plainMessageText } from "@zeke/shared/mentionClaims";
import { searchMaxQueryLength } from "@zeke/shared/searchQuery";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import type { SetTimer } from "../lib/liveRoom.ts";
import { searchFailureSentence } from "../lib/searchModel.ts";
import type { Doc, SearchHit } from "../lib/wire.ts";
import type { BoardCardServices } from "./docServices.ts";
import { searchDebounceMs } from "./searchController.ts";

/**
 * What a whiteboard's "From Zeke" finds: the workspace's docs, decks and
 * sheets as the phone lists them, at once, then what the workspace's own
 * search finds in them and in messages. A whiteboard is no card. An answer
 * to an older query is never shown.
 */

export interface BoardCardResult {
  readonly key: string;
  readonly kind: "doc" | "slides" | "sheets" | "message";
  readonly title: string;
  readonly detail: string;
  readonly target: WhiteboardCardTarget;
}

export interface BoardCardResults {
  readonly results: ReadonlyArray<BoardCardResult>;
  readonly searching: boolean;
  /** Why some of what matches may be missing. */
  readonly problem: string | null;
}

export interface BoardCardSearchOptions {
  readonly services: BoardCardServices;
  readonly docs: () => ReadonlyArray<Doc>;
  readonly names: () => BoardCardNames;
  readonly onResults: (results: BoardCardResults) => void;
  readonly setTimer: SetTimer;
}

const listedDocs = 8;
const hitsAsked = 10;

const isCardKind = (kind: DocKind): kind is Exclude<DocKind, "whiteboard"> => kind !== "whiteboard";

const docResult = (docId: string, kind: DocKind, title: string): ReadonlyArray<BoardCardResult> =>
  isCardKind(kind)
    ? [
        {
          key: docId,
          kind,
          title: cardTitleOf(title),
          detail: boardCardKinds[kind],
          target: { kind, docId },
        },
      ]
    : [];

const hitResults =
  (viewerId: string, { personOf }: BoardCardNames) =>
  (hit: SearchHit): ReadonlyArray<BoardCardResult> => {
    if (hit["_tag"] === "SearchDocHit") return docResult(hit.docId, hit.kind, hit.title);
    if (hit["_tag"] !== "SearchMessageHit") return [];
    const { channelId, channelName, messageId, author, slackAuthor, fileCount } = hit;
    const words = plainMessageText(hit.excerpt, personOf).replaceAll(/\s+/g, " ").trim();
    const text =
      words === ""
        ? filesPreviewText(fileCount)
        : `${hit.excerptCutBefore ? "…" : ""}${words}${hit.excerptCut ? "…" : ""}`;
    return [
      {
        key: messageId,
        kind: "message",
        title: `${author?.name ?? slackAuthor?.name ?? "Someone"}: ${text}`,
        detail:
          channelName === null
            ? `Message with ${conversationTitle(hit.people, viewerId, hit.slackPeople)}`
            : `Message in # ${channelName}`,
        target: { kind: "message", channelId, messageId },
      },
    ];
  };

const nothing = (): void => undefined;

export const createBoardCardSearch = (options: BoardCardSearchOptions) => {
  let stopLast = nothing;

  const listed = (query: string) => {
    const words = query.toLowerCase();
    return options
      .docs()
      .filter(({ title }) => cardTitleOf(title).toLowerCase().includes(words))
      .sort((a, b) => Date.parse(b.editedAt) - Date.parse(a.editedAt))
      .flatMap(({ id, kind, title }) => docResult(id, kind, title))
      .slice(0, listedDocs);
  };

  return {
    search: (text: string) => {
      stopLast();
      const q = text.trim();
      const known = listed(q);
      const place = options.services.place();
      if (q === "" || q.length > searchMaxQueryLength || place === null) {
        options.onResults({ results: known, searching: false, problem: null });
        return;
      }
      options.onResults({ results: known, searching: true, problem: null });
      const leaving = new AbortController();
      const cancelTimer = options.setTimer(() => {
        const asked = (["docs", "messages"] as const).map((tab) =>
          options.services.search(
            place,
            { q, tab, limit: hitsAsked, sort: "relevant" },
            leaving.signal,
          ),
        );
        void Promise.all(asked).then((answers) => {
          if (leaving.signal.aborted) return;
          const read = hitResults(place.accountId, options.names());
          const found = answers.flatMap((answer) =>
            answer.ok ? answer.value.hits.flatMap(read) : [],
          );
          const shown = new Set(known.map(({ key }) => key));
          let problem: string | null = null;
          for (const answer of answers) {
            if (!answer.ok && answer.error.kind !== "moved") {
              problem = searchFailureSentence(answer.error);
            }
          }
          options.onResults({
            results: [...known, ...found.filter(({ key }) => !shown.has(key))],
            searching: false,
            problem,
          });
        });
      }, searchDebounceMs);
      stopLast = () => {
        cancelTimer();
        leaving.abort();
      };
    },
    stop: () => stopLast(),
  };
};

export type BoardCardSearch = ReturnType<typeof createBoardCardSearch>;

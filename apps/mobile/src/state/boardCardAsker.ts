import type {
  AnsweredBoardCard,
  BoardCardAnswer,
  BoardCardAsker,
  BoardCardSource,
  BoardPlace,
} from "@zeke/board-editor/cardAnswers";
import { keyOf } from "@zeke/board-editor/cardContents";
import type { ApiFailure } from "../lib/apiClient.ts";
import { boardCardPartsOf } from "../lib/boardCardParts.ts";
import type { BoardCardServices } from "./docServices.ts";

/**
 * Asks the server what one open whiteboard's cards show the person signed
 * in, as the desktop's main process does (`BoardCards.ts` there). What a
 * card shows is that person's to see and not the board's, so the answers
 * are kept in memory only, for this board while it is open: never in the
 * cache, a file or a log.
 *
 * - The last answer stays for when the server cannot be reached. A lock is
 *   an answer too: it replaces what was there.
 * - What the person may have lost is forgotten before anything is asked
 *   again: a doc the docs list no longer holds, and every message once
 *   channels changed. An answer on its way at that moment is not kept.
 */

/** The most answers kept; those given longest ago go first. */
const maxKept = 500;

const failed = { status: "failed" } as const;
const locked = { status: "locked" } as const;
const lockedCard: AnsweredBoardCard = { _tag: "WhiteboardCardLocked" };

type Failure = ApiFailure | { readonly kind: "moved" };

/** The server's word that the person may not see it, or anything of the workspace. */
const endsAccess = (failure: Failure) =>
  failure.kind === "refused" &&
  (failure.tag === "DocNotFound" ||
    failure.tag === "WorkspaceNotFound" ||
    failure.tag === "WorkspaceActionNotAllowed");

export interface PhoneBoardCardAsker extends BoardCardAsker {
  /** The docs the server lists now; what is known of any other is forgotten. */
  readonly docsListed: (docIds: ReadonlySet<string>) => void;
  readonly forgetMessages: () => void;
  /** One of a deck's pictures as a `data:` address's bytes; `null` when it cannot be read now. */
  readonly picture: (docId: string, imageId: string) => Promise<Uint8Array | null>;
}

export const createBoardCardAsker = (
  services: BoardCardServices,
  place: BoardPlace,
): PhoneBoardCardAsker => {
  const answers = new Map<string, { readonly source: BoardCardSource; card: AnsweredBoardCard }>();
  /** Each source being asked for; one forgotten meanwhile is taken out, and its answer dropped. */
  const asking = new Map<string, { readonly source: BoardCardSource }>();
  let listed: ReadonlySet<string> | null = null;
  const leaving = new AbortController();

  const isStillAsked = (each: { readonly source: BoardCardSource }) =>
    asking.get(keyOf(each.source)) === each;

  const forgetWhere = (isLost: (source: BoardCardSource) => boolean) => {
    for (const [key, { source }] of answers) if (isLost(source)) answers.delete(key);
    for (const [key, { source }] of asking) if (isLost(source)) asking.delete(key);
  };

  const keep = (source: BoardCardSource, card: AnsweredBoardCard) => {
    const key = keyOf(source);
    answers.delete(key);
    answers.set(key, { source, card });
    for (const oldest of answers.keys()) {
      if (answers.size <= maxKept) break;
      answers.delete(oldest);
    }
  };

  const lastAnswer = (source: BoardCardSource): BoardCardAnswer => {
    const known = answers.get(keyOf(source));
    return known === undefined ? failed : { status: "last", card: known.card };
  };

  return {
    loadBoardCards: async ({ sources }) => {
      if (leaving.signal.aborted) return sources.map(() => failed);
      const asked = sources.map((source) => ({ source }));
      for (const each of asked) asking.set(keyOf(each.source), each);
      const result = await services.cards(place, sources, leaving.signal);
      const settled = asked.map((each, index): BoardCardAnswer => {
        const { source } = each;
        // Forgotten meanwhile: what this says may be from before the person lost it.
        if (!isStillAsked(each) || leaving.signal.aborted) return failed;
        if (result.ok) {
          const card = result.value[index];
          if (card === undefined) return failed;
          keep(source, card);
          return { status: "current", card };
        }
        if (result.error.kind === "offline") return lastAnswer(source);
        answers.delete(keyOf(source));
        return endsAccess(result.error) ? { status: "current", card: lockedCard } : failed;
      });
      for (const each of asked) if (isStillAsked(each)) asking.delete(keyOf(each.source));
      if (!result.ok && (result.error.kind === "unauthorized" || endsAccess(result.error))) {
        forgetWhere(() => true);
      }
      return settled;
    },

    loadBoardCardParts: async ({ kind, docId, parts }) => {
      if (leaving.signal.aborted) return failed;
      const result = await services.state(place, kind, docId, leaving.signal);
      if (leaving.signal.aborted) return failed;
      if (result.ok) {
        const read = boardCardPartsOf(result.value, kind, docId, parts);
        return read === null ? failed : { status: "done", ...read };
      }
      if (result.error.kind === "unauthorized") forgetWhere(() => true);
      if (!endsAccess(result.error)) return failed;
      const isAll = result.error.kind !== "refused" || result.error.tag !== "DocNotFound";
      forgetWhere((source) => isAll || (source.kind !== "message" && source.docId === docId));
      keep({ kind, docId }, lockedCard);
      return locked;
    },

    leaveBoardCards: () => {
      leaving.abort();
      answers.clear();
      asking.clear();
      return Promise.resolve();
    },

    docsListed: (docIds) => {
      const before = listed;
      listed = docIds;
      const isGone = (source: BoardCardSource) =>
        source.kind !== "message" && !docIds.has(source.docId);
      for (const [key, { source, card }] of answers) {
        if (isGone(source) && card["_tag"] !== "WhiteboardCardLocked") answers.delete(key);
      }
      for (const [key, { source }] of asking) {
        const wasListed = source.kind !== "message" && before?.has(source.docId) === true;
        if (isGone(source) && wasListed) asking.delete(key);
      }
    },

    forgetMessages: () => forgetWhere(({ kind }) => kind === "message"),

    picture: async (docId, imageId) => {
      if (leaving.signal.aborted) return null;
      const result = await services.picture(place, docId, imageId, leaving.signal);
      return result.ok && !leaving.signal.aborted ? result.value : null;
    },
  };
};

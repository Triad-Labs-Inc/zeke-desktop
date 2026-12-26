import {
  type BoardCard,
  type BoardCardNames,
  BoardCards,
  type DrawSlide,
  type ListedDoc,
} from "@zeke/board-editor/cardContents";
import { slidePictureIds } from "@zeke/board-editor/slidePicture";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import type { BoardCardSlide } from "../lib/boardCardParts.ts";
import {
  type PageCard,
  type PageCardBody,
  type PageCardChange,
  pageCardKeyOf,
} from "../lib/boardPageCards.ts";
import { changedAgo } from "../lib/docsListModel.ts";
import { imageDataUrlOf } from "../lib/docMediaModel.ts";
import { createBoardCardAsker, type PhoneBoardCardAsker } from "./boardCardAsker.ts";
import type { BoardCardServices } from "./docServices.ts";

/**
 * The cards of one open whiteboard on the phone: what they show is kept
 * here, in memory, and only what is drawn of the cards near the screen goes
 * to the board's page. The page says which those are; what a card then no
 * longer shows leaves the page with the next message, and the rest goes as
 * a whole when the board closes or the person leaves the workspace or the
 * account (`stop`).
 *
 * When to ask, and what to let go of, is as on the desktop (`BoardCards`).
 */

/** The most of a slide's pictures sent with it: what one card shows is small. */
const mostPictureLength = 4_000_000;

export interface BoardCardsLinkOptions {
  readonly services: BoardCardServices;
  readonly viewId: string;
  readonly send: (cards: ReadonlyArray<PageCardChange>) => void;
  readonly now?: () => number;
}

/** `null` for a slide whose pictures are too large to send. */
type DrawnSlide = BoardCardSlide | null;

interface Open {
  readonly cards: BoardCards<DrawnSlide>;
  readonly asker: PhoneBoardCardAsker;
  readonly stop: () => void;
}

const loading: PageCard = { status: "loading" };

/** The card as the page draws it, its body left out when the page has it: a slide with its pictures is large. */
const pageCardOf = (card: BoardCard<DrawnSlide>, keepsBody: boolean): PageCard => {
  if (card.status !== "ready") return card;
  const { body } = card.content;
  if (keepsBody) return { ...card, content: { ...card.content, body: null } };
  if (body.kind !== "picture") return { ...card, content: { ...card.content, body } };
  const { picture } = body;
  const drawn: PageCardBody =
    picture === null ? { kind: "note", text: "Open to see it" } : { kind: "picture", picture };
  return { ...card, content: { ...card.content, body: drawn } };
};

const sameWords = (a: BoardCard<DrawnSlide>, b: BoardCard<DrawnSlide>) => {
  if (a === b) return true;
  if (a.status !== "ready" || b.status !== "ready") return a.status === b.status;
  const [one, other] = [a.content, b.content];
  return (
    one.body === other.body &&
    one.title === other.title &&
    one.place === other.place &&
    one.label === other.label &&
    one.footer?.text === other.footer?.text &&
    one.footer?.isNew === other.footer?.isNew
  );
};

const drawSlide =
  (asker: PhoneBoardCardAsker): DrawSlide<DrawnSlide> =>
  async (docId, { slide, theme, number }) => {
    const pictures: Record<string, string> = {};
    let length = 0;
    for (const imageId of slidePictureIds({ slide, theme })) {
      const bytes = await asker.picture(docId, imageId);
      const dataUrl = bytes === null ? null : imageDataUrlOf(bytes);
      if (dataUrl === null) continue;
      length += dataUrl.length;
      if (length > mostPictureLength) return null;
      pictures[imageId] = dataUrl;
    }
    return { slide, theme, number, pictures };
  };

export const createBoardCardsLink = ({ services, viewId, send, now }: BoardCardsLinkOptions) => {
  let open: Open | null = null;
  /** What the page draws near the screen, by {@link pageCardKeyOf}. */
  let shown: ReadonlyMap<string, WhiteboardCardTarget> = new Map();
  /** What the page was last told of each. */
  const told = new Map<string, BoardCard<DrawnSlide>>();
  let names: BoardCardNames | null = null;
  let listed: ReadonlyMap<string, ListedDoc> | null = null;
  let isVisible = true;

  const tell = () => {
    const changes: Array<PageCardChange> = [];
    for (const [key, target] of shown) {
      const before = told.get(key);
      const card = open?.cards.get(target) ?? loading;
      // The page starts each card as one that loads.
      if (before === undefined ? card.status === "loading" : sameWords(before, card)) continue;
      told.set(key, card);
      const keepsBody =
        card.status === "ready" &&
        before?.status === "ready" &&
        before.content.body === card.content.body;
      changes.push({ target, card: pageCardOf(card, keepsBody) });
    }
    if (changes.length > 0) send(changes);
  };

  /** Everything goes, from here and from the page; nothing on its way lands. */
  const stop = () => {
    const closed = open;
    open = null;
    closed?.stop();
    tell();
    told.clear();
  };

  return {
    start: () => {
      const place = services.place();
      if (place === null || open !== null) return;
      const asker = createBoardCardAsker(services, place);
      const cards = new BoardCards<DrawnSlide>({
        zeke: asker,
        viewId,
        ...place,
        drawSlide: drawSlide(asker),
        ago: changedAgo,
        ...(now === undefined ? {} : { now }),
      });
      const stopTelling = cards.subscribe(tell);
      const stopHearing = services.onNotice((notice) => {
        if (typeof notice !== "string") {
          cards.messagesChanged({ channelIds: [notice.channelId] });
          return;
        }
        asker.forgetMessages();
        cards.messagesChanged({ channelIds: null });
      });
      open = {
        cards,
        asker,
        stop: () => {
          stopHearing();
          stopTelling();
          cards.close();
        },
      };
      cards.setVisible(isVisible);
      if (names !== null) cards.setNames(names);
      if (listed !== null) {
        asker.docsListed(new Set(listed.keys()));
        cards.docsChanged(listed);
      }
      cards.show([...shown.values()]);
    },

    stop,

    /** The page's cards near the screen now: it keeps nothing of any other. */
    shown: (targets: ReadonlyArray<WhiteboardCardTarget>) => {
      const next = new Map(targets.map((target) => [pageCardKeyOf(target), target]));
      shown = next;
      for (const key of told.keys()) if (!next.has(key)) told.delete(key);
      open?.cards.show([...next.values()]);
      tell();
    },

    /** The page is loading again, and has nothing. */
    pageEnded: () => {
      shown = new Map();
      told.clear();
      open?.cards.show([]);
    },

    setNames: (next: BoardCardNames) => {
      names = next;
      open?.cards.setNames(next);
    },

    /** The workspace's docs as the server lists them now; never the phone's copy of the list. */
    docsListed: (docs: ReadonlyMap<string, ListedDoc>) => {
      if (docs === listed) return;
      listed = docs;
      open?.asker.docsListed(new Set(docs.keys()));
      open?.cards.docsChanged(docs);
    },

    setVisible: (visible: boolean) => {
      if (visible === isVisible) return;
      isVisible = visible;
      open?.cards.setVisible(visible);
      if (visible) open?.cards.refresh();
    },

    /** Whether the card may be opened now, and for a reply the thread it is in. */
    opening: (target: WhiteboardCardTarget): { readonly parentMessageId: string | null } | null =>
      open?.cards.get(target).status === "ready"
        ? { parentMessageId: open.cards.parentMessageOf(target) }
        : null,
  };
};

export type BoardCardsLink = ReturnType<typeof createBoardCardsLink>;

import type { BoardCard, BoardCardHost, BoardCardPicture } from "@zeke/board-editor";
import { drawSlidePicture } from "@zeke/board-editor/slidePicture";
import manropeLatin from "@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import type { BoardCardSlide } from "../../src/lib/boardCardParts.ts";
import type { BoardToNativeMessage } from "../../src/lib/boardBridge.ts";
import {
  maxPageCards,
  type PageCard,
  type PageCardChange,
  pageCardKeyOf,
} from "../../src/lib/boardPageCards.ts";

/**
 * The cards the board draws, as the screen sent them: those near the screen
 * and no other. The page asks for nothing itself, and lets go of a card's
 * content the moment the screen says it shows something else or the card is
 * no longer near.
 */

interface Held {
  readonly card: BoardCard;
  /** The slide being drawn into `card`, or drawn already. */
  readonly slide: BoardCardSlide | null;
}

const loading: BoardCard = { status: "loading" };
/** Told of at most this often while the view moves. */
const tellAfterMs = 100;

const drawSlide = ({ slide, theme, number, pictures }: BoardCardSlide): Promise<BoardCardPicture> =>
  drawSlidePicture(
    { kind: "slide", slide, theme, number },
    {
      fontUrl: manropeLatin,
      readPicture: (imageId) => {
        const dataUrl = Object.hasOwn(pictures, imageId) ? pictures[imageId] : undefined;
        const mimeType = dataUrl?.slice("data:".length, dataUrl.indexOf(";"));
        return Promise.resolve(
          dataUrl === undefined || mimeType === undefined ? undefined : { dataUrl, mimeType },
        );
      },
    },
  );

export const createPageCards = (
  send: (message: BoardToNativeMessage) => void,
  draw: typeof drawSlide = drawSlide,
) => {
  const held = new Map<string, Held>();
  let near: ReadonlyMap<string, WhiteboardCardTarget> = new Map();
  /** The cards the screen was told of last: it sends those, and only they are held. */
  let told: ReadonlySet<string> = new Set();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();

  const changed = () => {
    for (const listener of listeners) listener();
  };

  const tellShown = () => {
    timer = undefined;
    if (near.size === told.size && [...near.keys()].every((key) => told.has(key))) return;
    told = new Set(near.keys());
    let isAnyGone = false;
    for (const key of held.keys()) {
      if (!told.has(key)) isAnyGone = held.delete(key) || isAnyGone;
    }
    // The board lets go of what it drew of them.
    if (isAnyGone) changed();
    send({ type: "cardsShown", targets: [...near.values()] });
  };

  const holdSlide = (key: string, card: BoardCard, slide: BoardCardSlide) => {
    const drawing: Held = { card, slide };
    held.set(key, drawing);
    const settle = (
      body: { kind: "picture"; picture: BoardCardPicture } | { kind: "note"; text: string },
    ) => {
      const now = held.get(key);
      // Another card, or none, by now: what was drawn is let go of.
      if (now?.slide !== slide || now.card.status !== "ready") return;
      held.set(key, { slide, card: { status: "ready", content: { ...now.card.content, body } } });
      changed();
    };
    draw(slide).then(
      (picture) => settle({ kind: "picture", picture }),
      () => settle({ kind: "note", text: "Preview not available" }),
    );
  };

  const hold = (key: string, card: PageCard) => {
    if (card.status !== "ready") {
      held.set(key, { card, slide: null });
      return;
    }
    const { body, ...words } = card.content;
    const before = held.get(key);
    if (body === null) {
      // The screen sends the whole card again if this one is not here any more.
      if (before?.card.status !== "ready") return;
      const content = { ...words, body: before.card.content.body };
      held.set(key, { slide: before.slide, card: { status: "ready", content } });
      return;
    }
    if (body.kind !== "picture") {
      held.set(key, { slide: null, card: { status: "ready", content: { ...words, body } } });
      return;
    }
    const drawnBefore = before?.card.status === "ready" ? before.card.content.body : null;
    const waiting = drawnBefore?.kind === "picture" ? drawnBefore : { kind: "loading" as const };
    holdSlide(key, { status: "ready", content: { ...words, body: waiting } }, body.picture);
  };

  const host: BoardCardHost = {
    get: (target) => held.get(pageCardKeyOf(target))?.card ?? loading,
    show: (targets) => {
      const next = new Map<string, WhiteboardCardTarget>();
      for (const target of targets) {
        if (next.size >= maxPageCards) break;
        next.set(pageCardKeyOf(target), target);
      }
      near = next;
      timer ??= setTimeout(tellShown, tellAfterMs);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open: (target) => send({ type: "openCard", target }),
    readLink: () => Promise.resolve(null),
    // Found in the screen's own sheet.
    search: () => () => undefined,
    choices: () => null,
  };

  return {
    host,
    receive: (changes: ReadonlyArray<PageCardChange>) => {
      for (const { target, card } of changes) {
        const key = pageCardKeyOf(target);
        if (told.has(key)) hold(key, card);
      }
      changed();
    },
  };
};

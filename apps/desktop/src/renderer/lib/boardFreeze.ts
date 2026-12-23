import type { BoardCardBody } from "@zeke/board-editor";
import { studioMaxDocumentAssets } from "@zeke/shared/studioDocumentContracts";
import {
  readStudioFrozenCard,
  type StudioFrozenCardBody,
  studioFrozenTextMaxLength,
  studioFrozenTitleMaxLength,
} from "@zeke/shared/studioBoards";
import { keepWholeCharacters } from "@zeke/shared/studioSlidesPlainText";
import { toWellFormedText } from "@zeke/shared/wellFormedText";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import type {
  PrivateCopyCard,
  PrivateCopyCards,
  PrivateCopyPicture,
} from "../../studioPrivateCopyIpc.ts";
import type { BoardCardAnswer, BoardCardPart, WhiteboardZekeApi } from "../../whiteboardIpc.ts";
import {
  boardCardKinds,
  boardCardMaxParts,
  type BoardCardNames,
  cardsPerRequest,
  type DrawSlide,
  hasParts,
  keyOf,
  type Part,
  partKeyOf,
  partOf,
  plainBodyOf,
  sourceOf,
} from "@zeke/board-editor/cardContents";
import { boardCardOf } from "./boardCardWords.ts";

/**
 * What a whiteboard's cards show this person at this moment, for a private
 * copy of the board to keep. Everything is asked of the server again, never
 * taken from what the page has: a copy must not keep what someone lost since.
 *
 * - The decks and workbooks are read first and the cards themselves last, so
 *   the last word on every card is whether it may be opened now. One that
 *   may not is left out, whatever was read of it before.
 * - A card that could not be asked about is counted (`failed`), and says so
 *   on the copy: it is never left out, which would show it as locked.
 */

/** A card on the board, by its own id. */
export interface CardToFreeze {
  readonly itemId: string;
  readonly target: WhiteboardCardTarget;
}

export interface FrozenBoard {
  readonly content: PrivateCopyCards;
  /** How many cards could not be loaded. */
  readonly failed: number;
}

export interface FreezeOptions {
  readonly zeke: Pick<
    WhiteboardZekeApi,
    "loadBoardCards" | "loadBoardCardParts" | "leaveBoardCards"
  >;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly names: BoardCardNames;
  readonly drawSlide: DrawSlide;
  /** A slide's drawing as a small picture's bytes. */
  readonly encodePicture?: (picture: Awaited<ReturnType<DrawSlide>>) => Promise<Uint8Array>;
  /** How many pictures the board itself has: a Studio file holds only so many. */
  readonly boardPictures: number;
  readonly signal: AbortSignal;
  /** Hears the share done. */
  readonly onProgress: (share: number) => void;
}

/** Twice what a new slide card draws, so it stays sharp when made larger. */
const pictureWidth = 800;

/**
 * The most characters all the bodies together take, as JSON: a Studio file
 * holds 10 MB (`studioMaxDocumentBytes`), the board itself among them.
 */
export const maxFrozenLength = 4_000_000;

const encodeSlide: NonNullable<FreezeOptions["encodePicture"]> = async ({
  image,
  width,
  height,
}) => {
  const canvas = document.createElement("canvas");
  canvas.width = pictureWidth;
  canvas.height = Math.max(1, Math.round((pictureWidth * height) / width));
  canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/webp", 0.85));
  // Its memory goes now, not when it is collected: there can be hundreds.
  canvas.width = 0;
  if (blob === null) throw new Error("The slide could not be drawn.");
  return new Uint8Array(await blob.arrayBuffer());
};

const batchesOf = <A>(all: ReadonlyArray<A>, size: number): ReadonlyArray<ReadonlyArray<A>> =>
  Array.from({ length: Math.ceil(all.length / size) }, (_, index) =>
    all.slice(index * size, (index + 1) * size),
  );

const cut = (text: string, length: number) => toWellFormedText(keepWholeCharacters(text, length));

const note = (text: string): StudioFrozenCardBody => ({ kind: "note", text });

const tooMuch = note("There was too much on this board to copy what this card shows.");

const placeOf = ({ kind }: WhiteboardCardTarget) =>
  kind === "message" ? "Message" : boardCardKinds[kind];

const notLoaded = ({ itemId, target }: CardToFreeze): PrivateCopyCard => ({
  itemId,
  title: "Couldn’t load this",
  place: placeOf(target),
  body: note("It couldn’t be loaded when this board was copied."),
});

/** A document's parts as its cards keep them, by part; one that failed is not among them. */
type PartBodies = ReadonlyMap<string, StudioFrozenCardBody>;

export const freezeBoardCards = async (
  cards: ReadonlyArray<CardToFreeze>,
  options: FreezeOptions,
): Promise<FrozenBoard> => {
  const { zeke, accountId, workspaceId, names, drawSlide, signal, onProgress } = options;
  const encodePicture = options.encodePicture ?? encodeSlide;
  const place = { accountId, workspaceId };
  const sources = new Map(cards.map(({ target }) => [keyOf(sourceOf(target)), sourceOf(target)]));
  const wanted = new Map<string, Map<string, Part>>();
  for (const { target } of cards) {
    if (!hasParts(target)) continue;
    const key = keyOf(sourceOf(target));
    const parts = wanted.get(key) ?? new Map<string, Part>();
    parts.set(partKeyOf(partOf(target)), partOf(target));
    wanted.set(key, parts);
  }
  const pictures = new Map<string, PrivateCopyPicture>();
  const mostPictures = Math.max(0, studioMaxDocumentAssets - options.boardPictures);

  const steps = wanted.size + Math.ceil(sources.size / cardsPerRequest);
  let done = 0;
  const step = () => onProgress((done += 1) / Math.max(1, steps));

  const frozenPart = async (docId: string, part: BoardCardPart): Promise<StudioFrozenCardBody> => {
    if (part.kind !== "slide") return plainBodyOf(part);
    if (pictures.size >= mostPictures) return tooMuch;
    const drawn = await drawSlide(docId, part);
    const bytes = await encodePicture(drawn);
    const id = `slide-${pictures.size + 1}`;
    pictures.set(id, { id, bytes });
    return { kind: "picture", assetId: id, width: drawn.width, height: drawn.height };
  };

  const viewId = crypto.randomUUID();
  const readParts = async (key: string, parts: ReadonlyMap<string, Part>): Promise<PartBodies> => {
    const bodies = new Map<string, StudioFrozenCardBody>();
    const source = sources.get(key);
    if (source === undefined || source.kind === "message" || source.kind === "doc") return bodies;
    const { kind, docId } = source;
    for (const batch of batchesOf([...parts], boardCardMaxParts)) {
      signal.throwIfAborted();
      const of = { ...place, viewId, docId, parts: batch.map(([, part]) => part) };
      const answer = await zeke
        .loadBoardCardParts(kind === "slides" ? { ...of, kind } : { ...of, kind })
        .catch(() => ({ status: "failed" }) as const);
      if (answer.status !== "done") return bodies;
      for (const [index, [partKey]] of batch.entries()) {
        signal.throwIfAborted();
        const part = answer.parts[index];
        if (part === undefined) continue;
        const body = await frozenPart(docId, part).catch(() => null);
        if (body !== null) bodies.set(partKey, body);
      }
    }
    return bodies;
  };

  const askCards = async (keys: ReadonlyArray<string>, answers: Map<string, BoardCardAnswer>) => {
    for (const batch of batchesOf(keys, cardsPerRequest)) {
      signal.throwIfAborted();
      const asked = batch.flatMap((key) => sources.get(key) ?? []);
      const answered = await zeke
        .loadBoardCards({ ...place, sources: asked })
        .catch((): ReadonlyArray<BoardCardAnswer> => []);
      batch.forEach((key, index) => answers.set(key, answered[index] ?? { status: "failed" }));
      step();
    }
  };

  const stopWaiting = () => void zeke.leaveBoardCards(viewId).catch(() => undefined);
  signal.addEventListener("abort", stopWaiting, { once: true });
  try {
    const partBodies = new Map<string, PartBodies>();
    for (const [key, parts] of wanted) {
      partBodies.set(key, await readParts(key, parts));
      step();
    }
    const answers = new Map<string, BoardCardAnswer>();
    await askCards([...sources.keys()], answers);
    // Main keeps back an answer that something changed under: asked once more, before saying so.
    const again = [...answers].flatMap(([key, { status }]) => (status === "failed" ? [key] : []));
    done -= Math.ceil(again.length / cardsPerRequest);
    await askCards(again, answers);
    signal.throwIfAborted();

    const frozen: Array<PrivateCopyCard> = [];
    const shown = new Set<string>();
    let failed = 0;
    let length = 0;
    const fail = (card: CardToFreeze) => {
      failed += 1;
      frozen.push(notLoaded(card));
    };
    for (const card of cards) {
      const { itemId, target } = card;
      const key = keyOf(sourceOf(target));
      const answer = answers.get(key);
      // "last" is what the server said before: only what it says now is kept.
      if (answer?.status !== "current") {
        fail(card);
        continue;
      }
      const drawn = boardCardOf(answer, noBody, names, { now: 0, changedAt: null });
      if (drawn.status !== "ready") continue;
      const { content } = drawn;
      const own = content.body === noBody ? null : frozenTextOf(content.body);
      const body = own ?? partBodies.get(key)?.get(partKeyOf(partOf(target)));
      if (body === undefined) {
        fail(card);
        continue;
      }
      length += JSON.stringify(body).length;
      const kept: PrivateCopyCard = {
        itemId,
        title: cut(content.title, studioFrozenTitleMaxLength),
        place: cut(content.place, studioFrozenTitleMaxLength),
        body: length > maxFrozenLength ? tooMuch : body,
      };
      if (readStudioFrozenCard({ ...kept, copiedAt: new Date(0).toISOString() }) === null) {
        fail(card);
        continue;
      }
      if (kept.body.kind === "picture") shown.add(kept.body.assetId);
      frozen.push(kept);
    }
    return {
      content: {
        cards: frozen,
        pictures: [...pictures.values()].filter(({ id }) => shown.has(id)),
      },
      failed,
    };
  } finally {
    signal.removeEventListener("abort", stopWaiting);
    stopWaiting();
  }
};

/** Stands for a deck's or workbook's part, which is read apart from its card. */
const noBody: BoardCardBody = { kind: "loading" };

const frozenTextOf = (body: BoardCardBody): StudioFrozenCardBody =>
  body.kind === "text" || body.kind === "note"
    ? { kind: body.kind, text: cut(body.text, studioFrozenTextMaxLength) }
    : note("Nothing here yet");

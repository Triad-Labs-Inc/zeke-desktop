import type {
  BoardCard,
  BoardCardBody,
  BoardCardContent,
  BoardCardPicture,
  BoardCardSource,
} from "@zeke/board-editor";
import { spokenLine } from "@zeke/board-editor/cardContents";
import { whiteboardRootNames } from "@zeke/doc-format/whiteboardEditing";
import {
  readStudioFrozenCard,
  studioBoardFrozenKey,
  type StudioFrozenCard,
} from "@zeke/shared/studioBoards";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import * as Y from "yjs";

/**
 * What the cards of a private whiteboard show: what the board's file keeps
 * from the day it was copied. A card that kept nothing is one the person
 * could not open then, and looks as it did in the Space. No server is ever
 * asked, so no card says whether its original changed or is gone.
 */

const locked: BoardCard = { status: "locked" };
/** For what a newer app froze. */
const blank: BoardCard = { status: "blank" };

/** "22 Dec", with the year of another year. */
export const copiedOn = (copiedAt: string, now: Date = new Date()): string => {
  const date = new Date(copiedAt);
  return date.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
};

const contentOf = (
  { copiedAt, title, place }: StudioFrozenCard,
  target: WhiteboardCardTarget,
  body: BoardCardBody,
): BoardCardContent => {
  const copied = copiedOn(copiedAt);
  const words = body.kind === "text" ? `, ${spokenLine(body.text)}` : "";
  return {
    title,
    place,
    body,
    footer: { text: `Copied ${copied}`, isNew: false, isPast: true },
    label:
      target.kind === "message"
        ? `Message from ${title}, ${place}${words}, copied ${copied}`
        : `${place}, ${spokenLine(title)}, copied ${copied}`,
  };
};

type Picture = BoardCardPicture | "loading" | "failed";

interface Shown {
  /** The entry as the board stores it, and what it reads as. */
  readonly stored: unknown;
  readonly frozen: StudioFrozenCard | null;
  readonly picture: Picture | null;
  readonly card: BoardCard;
}

const bodyOf = ({ body }: StudioFrozenCard, picture: Picture | null): BoardCardBody => {
  if (body.kind !== "picture") return body;
  if (picture === "failed") return { kind: "note", text: "This picture is gone" };
  return picture === null || picture === "loading"
    ? { kind: "loading" }
    : { kind: "picture", picture };
};

export class StudioBoardCards implements BoardCardSource {
  readonly #items: Y.Map<unknown>;
  /** The address of one of the board's pictures. */
  readonly #resolve: (assetId: string) => Promise<string>;
  readonly #listeners = new Set<() => void>();
  readonly #pictures = new Map<string, Picture>();
  readonly #loading = new Map<string, Promise<void>>();
  /** What each card showed last: the canvas lays a card out anew for each new object. */
  readonly #shown = new Map<string, Shown>();

  constructor(ydoc: Y.Doc, resolve: (assetId: string) => Promise<string>) {
    this.#items = ydoc.getMap<unknown>(whiteboardRootNames.items);
    this.#resolve = resolve;
  }

  readonly get = (target: WhiteboardCardTarget, itemId: string): BoardCard => {
    const item = this.#items.get(itemId);
    const stored: unknown = item instanceof Y.Map ? item.get(studioBoardFrozenKey) : undefined;
    if (stored === undefined) return locked;
    const known = this.#shown.get(itemId);
    const isKnown = known?.stored === stored;
    const frozen = isKnown ? known.frozen : readStudioFrozenCard(stored);
    const picture = frozen?.body.kind === "picture" ? this.#pictureOf(frozen.body.assetId) : null;
    if (isKnown && known.picture === picture) return known.card;
    const card: BoardCard =
      frozen === null
        ? blank
        : { status: "ready", content: contentOf(frozen, target, bodyOf(frozen, picture)) };
    this.#shown.set(itemId, { stored, frozen, picture, card });
    return card;
  };

  readonly show = (): void => undefined;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Loads the picture of every card, for an export that draws them all at once. */
  async loadAll(): Promise<void> {
    for (const item of this.#items.values()) {
      const body =
        item instanceof Y.Map ? readStudioFrozenCard(item.get(studioBoardFrozenKey))?.body : null;
      if (body?.kind === "picture") this.#pictureOf(body.assetId);
    }
    await Promise.all(this.#loading.values());
  }

  #pictureOf(assetId: string): Picture {
    const known = this.#pictures.get(assetId);
    if (known !== undefined) return known;
    this.#pictures.set(assetId, "loading");
    const load = this.#resolve(assetId)
      .then(async (address): Promise<Picture> => {
        const image = new Image();
        image.src = address;
        await image.decode();
        return { image, width: image.naturalWidth, height: image.naturalHeight };
      })
      .catch((): Picture => "failed")
      .then((picture) => {
        this.#pictures.set(assetId, picture);
        this.#loading.delete(assetId);
        for (const listener of this.#listeners) listener();
      });
    this.#loading.set(assetId, load);
    return "loading";
  }
}

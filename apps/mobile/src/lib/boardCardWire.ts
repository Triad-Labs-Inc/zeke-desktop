import type { AnsweredBoardCard, BoardCardSource } from "@zeke/board-editor/cardAnswers";
import { isIntAtLeast, isRecord, readEach } from "./wire.ts";

/**
 * What the server answers of a whiteboard's cards (`WhiteboardCards.ts` in
 * `@zeke/shared`, copied because that module brings Effect), read by hand.
 * An answer about another document or message than the one asked for reads
 * as nothing.
 */

export type { BoardCardSource } from "@zeke/board-editor/cardAnswers";

/** `whiteboardCardsMaxTargets`. */
export const boardCardsMaxTargets = 50;

export type BoardCardStateKind = "slides" | "sheets";

export interface BoardCardState {
  readonly kind: BoardCardStateKind;
  readonly docId: string;
  readonly formatVersion: number;
  /** One whole Yjs update in base64; `null` for a document nobody opened yet. */
  readonly snapshot: string | null;
}

const isText = (value: unknown): value is string => typeof value === "string";
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);

const readAuthor = (value: unknown): { readonly name: string } | null | undefined => {
  if (value === null) return null;
  return isRecord(value) && isText(value["name"]) ? { name: value["name"] } : undefined;
};

const readCard = (value: unknown): AnsweredBoardCard | undefined => {
  if (!isRecord(value)) return undefined;
  switch (value["_tag"]) {
    case "WhiteboardCardLocked":
      return { _tag: "WhiteboardCardLocked" };
    case "WhiteboardDocCard": {
      const { kind, docId, title, editedAt, preview } = value;
      return (kind === "doc" || kind === "slides" || kind === "sheets") &&
        isText(docId) &&
        isText(title) &&
        isText(editedAt) &&
        isTextOrNull(preview)
        ? {
            _tag: "WhiteboardDocCard",
            kind,
            docId,
            title,
            editedAt,
            // A deck's text would hold its speaker notes: none is taken, whatever the server says.
            preview: kind === "slides" ? null : preview,
          }
        : undefined;
    }
    case "WhiteboardMessageCard": {
      const { channelId, channelKind, channelName, messageId, parentMessageId } = value;
      const { excerpt, excerptCut, fileCount, createdAt, editedAt } = value;
      const author = readAuthor(value["author"]);
      const slackAuthor = readAuthor(value["slackAuthor"]);
      return isText(channelId) &&
        (channelKind === "channel" || channelKind === "conversation") &&
        isTextOrNull(channelName) &&
        isText(messageId) &&
        isTextOrNull(parentMessageId) &&
        author !== undefined &&
        slackAuthor !== undefined &&
        isText(excerpt) &&
        typeof excerptCut === "boolean" &&
        isIntAtLeast(fileCount, 0) &&
        isText(createdAt) &&
        isTextOrNull(editedAt)
        ? {
            _tag: "WhiteboardMessageCard",
            channelId,
            channelKind,
            channelName,
            messageId,
            parentMessageId,
            author,
            slackAuthor,
            excerpt,
            excerptCut,
            fileCount,
            createdAt,
            editedAt,
          }
        : undefined;
    }
    default:
      return undefined;
  }
};

const isAbout = (card: AnsweredBoardCard, source: BoardCardSource): boolean => {
  if (card["_tag"] === "WhiteboardCardLocked") return true;
  if (card["_tag"] === "WhiteboardMessageCard") {
    return (
      source.kind === "message" &&
      card.channelId === source.channelId &&
      card.messageId === source.messageId
    );
  }
  return source.kind === card.kind && card.docId === source.docId;
};

/** One card for each of `sources`, in order; `undefined` for any other answer. */
export const readBoardCards =
  (sources: ReadonlyArray<BoardCardSource>) =>
  (body: unknown): ReadonlyArray<AnsweredBoardCard> | undefined => {
    if (!isRecord(body) || body["_tag"] !== "WhiteboardCardList") return undefined;
    const cards = readEach(body["cards"], readCard);
    const areAbout =
      cards?.length === sources.length &&
      sources.every((source, index) => {
        const card = cards[index];
        return card !== undefined && isAbout(card, source);
      });
    return areAbout ? cards : undefined;
  };

export const readBoardCardState = (body: unknown): BoardCardState | undefined => {
  if (!isRecord(body) || body["_tag"] !== "WhiteboardCardState") return undefined;
  const { kind, docId, formatVersion, snapshot } = body;
  return (kind === "slides" || kind === "sheets") &&
    isText(docId) &&
    isIntAtLeast(formatVersion, 1) &&
    isTextOrNull(snapshot)
    ? { kind, docId, formatVersion, snapshot }
    : undefined;
};

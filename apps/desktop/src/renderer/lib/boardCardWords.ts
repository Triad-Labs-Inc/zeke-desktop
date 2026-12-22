import type { BoardCard, BoardCardBody, BoardCardContent } from "@zeke/board-editor";
import { filesPreviewText } from "@zeke/shared/conversationPreviews";
import { plainMessageText } from "@zeke/shared/mentionClaims";
import type { BoardCardAnswer } from "../../whiteboardIpc.ts";
import { docTitleOf } from "./docsSidebar.ts";
import { relativeTime } from "./relativeTime.ts";

/**
 * A whiteboard card's words, from what main answered for it. A card with
 * nothing to show is the same locked card whatever the server knows, and
 * nothing here can say more: the answer does not.
 */

/** The names a card's message needs, which only the window has at hand. */
export interface BoardCardNames {
  readonly personOf: (userId: string) => string | undefined;
  /** The people of a conversation; `undefined` for one the window does not list. */
  readonly conversationOf: (channelId: string) => string | undefined;
}

type ShownAnswer = Extract<BoardCardAnswer, { readonly card: unknown }>;
type AnsweredCard = ShownAnswer["card"];

export const isLockedCard = (card: AnsweredCard) => !("title" in card || "messageId" in card);

/** What each kind is called on its card, and in "+". */
export const boardCardKinds = { doc: "Doc", sheets: "Sheet", slides: "Slides" } as const;

const longestSpoken = 160;

/** The start of `text` as one line, for a screen reader. */
export const spokenLine = (text: string) => {
  const line = text.replaceAll(/\s+/g, " ").trim();
  return line.length > longestSpoken ? `${line.slice(0, longestSpoken).trimEnd()}…` : line;
};

export interface BoardCardMoment {
  readonly now: number;
  /** When this window saw it change, while it was on the board; `null` when it did not. */
  readonly changedAt: number | null;
}

/** How long a change shows as one that just happened. */
export const justNowMs = 60_000;

const footerOf = (
  answer: ShownAnswer,
  editedAt: string | null,
  { now, changedAt }: BoardCardMoment,
): BoardCardContent["footer"] => {
  const isNew = changedAt !== null && now - changedAt < justNowMs;
  const edited = editedAt === null ? null : `Edited ${relativeTime(Date.parse(editedAt), now)}`;
  const parts = [
    // What the server said last, while it cannot be asked.
    answer.status === "last" ? "Offline" : null,
    isNew ? "Updated just now" : edited,
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : { text: parts.join(" · "), isNew };
};

/**
 * What to draw for `answer`. `partBody` is what a sheet's or deck's card
 * draws, which comes after its title.
 */
export const boardCardOf = (
  answer: BoardCardAnswer | null,
  partBody: BoardCardBody,
  names: BoardCardNames,
  moment: BoardCardMoment,
): BoardCard => {
  if (answer === null) return { status: "loading" };
  if (answer.status === "failed") return { status: "failed" };
  const { card } = answer;
  if ("title" in card) {
    const { kind, preview, editedAt } = card;
    const title = docTitleOf(card.title);
    const text = (preview ?? "").trim();
    const place = boardCardKinds[kind];
    const ownText: BoardCardBody =
      text === "" ? { kind: "note", text: "Nothing here yet" } : { kind: "text", text };
    return {
      status: "ready",
      content: {
        title,
        place,
        body: kind === "doc" ? ownText : partBody,
        footer: footerOf(answer, editedAt, moment),
        label: `${place}, ${spokenLine(title)}`,
      },
    };
  }
  if ("messageId" in card) {
    const { author, slackAuthor, channelId, channelName, fileCount } = card;
    const title = author?.name ?? slackAuthor?.name ?? "Someone";
    const place =
      channelName === null
        ? (names.conversationOf(channelId) ?? "Direct message")
        : `# ${channelName}`;
    const words = plainMessageText(card.excerpt, names.personOf).trim();
    const text =
      words === "" ? filesPreviewText(fileCount) : `${words}${card.excerptCut ? "…" : ""}`;
    return {
      status: "ready",
      content: {
        title,
        place,
        body:
          words === "" && fileCount === 0
            ? { kind: "note", text: "No text" }
            : { kind: "text", text },
        footer: footerOf(answer, null, moment),
        label: `Message from ${title}, ${place}, ${spokenLine(text)}`,
      },
    };
  }
  return { status: "locked" };
};

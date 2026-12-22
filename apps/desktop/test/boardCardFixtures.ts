import type { WhiteboardCard } from "@zeke/shared";

/** Whiteboard cards as the server answers them, for the main process's tests and the window's. */

export type CardEncoded = typeof WhiteboardCard.Encoded;

export const cardUuid = (n: number) => `60000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const docCard = (
  kind: "doc" | "slides" | "sheets",
  docId: string,
  title: string,
  more: { readonly editedAt?: string; readonly preview?: string | null } = {},
): CardEncoded => ({
  _tag: "WhiteboardDocCard",
  kind,
  docId,
  title,
  editedAt: more.editedAt ?? "2026-12-01T10:00:00.000Z",
  preview: more.preview === undefined ? (kind === "slides" ? null : "The start") : more.preview,
});

export const messageCard = (
  channelId: string,
  messageId: string,
  excerpt: string,
  more: Partial<Extract<CardEncoded, { _tag: "WhiteboardMessageCard" }>> = {},
): CardEncoded => ({
  _tag: "WhiteboardMessageCard",
  channelId,
  channelKind: "channel",
  channelName: "support",
  messageId,
  parentMessageId: null,
  author: { _tag: "Person", userId: "user-dev", name: "Dev Malhotra", image: null },
  slackAuthor: null,
  excerpt,
  excerptCut: false,
  fileCount: 0,
  createdAt: "2026-12-01T09:00:00.000Z",
  editedAt: null,
  ...more,
});

export interface CardTarget {
  readonly kind: string;
  readonly docId?: string;
  readonly channelId?: string;
  readonly messageId?: string;
}

/** The card key of a target: one document asked for as another kind is another card. */
export const cardKey = ({ kind, docId, channelId, messageId }: CardTarget) =>
  kind === "message" ? `message ${channelId} ${messageId}` : `${kind} ${docId}`;

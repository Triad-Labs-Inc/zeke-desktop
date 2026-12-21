import type { SavedItem } from "@zeke/shared";

/** A saved item as the server sends it. */
export type SavedItemEncoded = typeof SavedItem.Encoded;

/** A saved item of `messageId` in channel `channelId` ("general"), in progress, no reminder. */
export const savedItem = (
  id: string,
  messageId: string,
  channelId: string,
  fields: Partial<SavedItemEncoded> = {},
): SavedItemEncoded => ({
  _tag: "SavedItem",
  id,
  workspaceId: "w",
  messageId,
  status: "in_progress",
  remindAt: null,
  remindedAt: null,
  isDue: false,
  savedAt: "2026-12-20T09:00:00.000Z",
  updatedAt: "2026-12-20T09:00:00.000Z",
  channelId,
  channelKind: "channel",
  channelName: "general",
  channelVisibility: "public",
  people: [],
  slackPeople: [],
  parentMessageId: null,
  sequence: 1,
  text: "Please read the plan",
  author: {
    _tag: "Person",
    userId: "graceUserId00000000000000000000g",
    name: "Grace",
    image: null,
  },
  slackAuthor: null,
  messageCreatedAt: "2026-12-19T09:00:00.000Z",
  replyCount: 0,
  fileCount: 0,
  docShared: null,
  ...fields,
});

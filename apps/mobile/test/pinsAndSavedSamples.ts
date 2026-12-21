import { localTime, person, uuidOf } from "./chatSamples.ts";
import { acmeWorkspace, ada, bram } from "./fakes.ts";
import { generalChannel } from "./shellSamples.ts";

/**
 * Pins and saved items as the server writes them (`Pins.ts`,
 * `SavedItems.ts`), in general of Acme, with synthetic people only.
 */

const channelId = generalChannel.id;
const workspaceId = acmeWorkspace.id;

export const pinBody = {
  pinnedByUserId: ada.id,
  pinnedByName: ada.name,
  pinnedAt: localTime(10),
};

export const pinnedItemBody = (sequence: number, overrides: Record<string, unknown> = {}) => ({
  id: uuidOf(sequence, 1),
  channelId,
  sequence,
  position: sequence * 2 - 1,
  parentMessageId: null,
  text: `Message ${sequence}`,
  mentions: null,
  author: person(bram),
  slackAuthor: null,
  createdAt: localTime(9, sequence),
  editedAt: null,
  replyCount: 0,
  files: [],
  docShared: null,
  ...pinBody,
  isSaved: false,
  ...overrides,
});

export const savedItemBody = (n: number, overrides: Record<string, unknown> = {}) => ({
  _tag: "SavedItem",
  id: uuidOf(n, 5),
  workspaceId,
  messageId: uuidOf(n, 1),
  status: "in_progress",
  remindAt: null,
  remindedAt: null,
  isDue: false,
  savedAt: localTime(11),
  updatedAt: localTime(11, n),
  channelId,
  channelKind: "channel",
  channelName: "general",
  channelVisibility: "public",
  people: [],
  slackPeople: [],
  parentMessageId: null,
  sequence: n,
  text: `Message ${n}`,
  author: person(bram),
  slackAuthor: null,
  messageCreatedAt: localTime(9, n),
  replyCount: 0,
  fileCount: 0,
  docShared: null,
  ...overrides,
});

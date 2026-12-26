import type { DraftPlaceFields } from "@zeke/shared/draftKeys";
import type { CacheDb, CachedDraft } from "../src/lib/cacheDb.ts";
import { ada, bram } from "./fakes.ts";
import { generalChannel, grace } from "./shellSamples.ts";

/**
 * Messages as the server writes them (the encoded JSON of `Message` in
 * `Messages.ts`, by position), with synthetic people only.
 */

/** A version 4 UUID made from `n`, so ids read in order in a test. */
export const uuidOf = (n: number, kind = 0) =>
  `${String(kind).padStart(8, "0")}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

/** A local time on 9 December 2026, so day separators read the same in every time zone. */
export const localTime = (hour: number, minute = 0, day = 9) =>
  new Date(2026, 11, day, hour, minute).toISOString();

export const person = (user: { readonly id: string; readonly name: string }) => ({
  _tag: "Person" as const,
  userId: user.id,
  name: user.name,
  image: null,
});

export type MessageBody = Record<string, unknown> & {
  readonly id: string;
  readonly sequence: number;
};

/** A written message of channel `channelId`, number `sequence`, at position `2 * sequence - 1`. */
export const messageBody = (
  sequence: number,
  overrides: Record<string, unknown> = {},
): MessageBody => ({
  _tag: "Message",
  id: uuidOf(sequence, 1),
  channelId: generalChannel.id,
  sequence,
  position: sequence * 2 - 1,
  clientMessageId: uuidOf(sequence, 2),
  author: person(bram),
  text: `Message ${sequence}`,
  createdAt: localTime(9, sequence),
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
  editedAt: null,
  change: null,
  deletedAt: null,
  reactions: [],
  files: [],
  ...overrides,
});

export const adaAuthor = person(ada);
export const graceAuthor = person(grace);

/** A draft as the phone's store keeps it: written here, never sent up. */
export const cachedDraft = (
  text: string,
  change: Partial<CachedDraft> & Pick<CachedDraft, "channelId">,
): CachedDraft => ({
  parentMessageId: null,
  id: uuidOf(1, 8),
  text,
  picked: [],
  updatedAt: 1,
  serverUpdatedAt: null,
  leftPhone: false,
  isChanged: true,
  shared: null,
  ...change,
});

/** Puts `draft` in the phone's store, as an earlier run of the app left it. */
export const seedDraft = (
  cache: CacheDb,
  accountId: string,
  workspaceId: string,
  draft: CachedDraft,
): Promise<void> =>
  cache.writeDrafts(accountId, workspaceId, {
    boxes: [{ channelId: draft.channelId, parentMessageId: draft.parentMessageId, draft }],
    ended: [],
  });

/** The drafts the phone's store keeps of a workspace. */
export const storedDrafts = async (cache: CacheDb, accountId: string, workspaceId: string) =>
  (await cache.loadDrafts(accountId, workspaceId)).drafts;

/** The words the phone's store keeps for a box, or `undefined`. */
export const storedDraftText = async (
  cache: CacheDb,
  place: DraftPlaceFields,
): Promise<string | undefined> =>
  (await storedDrafts(cache, place.accountId, place.workspaceId)).find(
    ({ channelId, parentMessageId }) =>
      channelId === place.channelId && parentMessageId === place.parentMessageId,
  )?.text;

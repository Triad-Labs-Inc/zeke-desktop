import { assert, describe, it } from "@effect/vitest";
import type { ChannelView } from "@zeke/shared";
import { DateTime } from "effect";
import { afterEach } from "vitest";
import { openCacheDatabase } from "../src/main/cache/cacheDatabase.ts";
import { cacheFileName, prepareCacheFile } from "../src/main/cache/cacheFiles.ts";
import { newestPageStretch, type PlacedMessage } from "../src/main/cache/messageRuns.ts";
import { toMessageView } from "../src/main/messages/messageViews.ts";
import { cachedMessages, makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";

/**
 * A doc card in this computer's cache: it reads back as the card it was,
 * and, like a history line, is never a written message to the local
 * retention check, since the server keeps it.
 */

afterEach(removeCacheFolders);

const ada = "adaUserId0000000000000000000000a";
const engine = "00000000-0000-4000-8000-000000000001";
const generalId = "20000000-0000-4000-8000-000000000001";

const general: ChannelView = {
  id: generalId,
  name: "general",
  visibility: "public",
  isGeneral: true,
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
};

const uuid = (prefix: number, sequence: number) =>
  `${String(prefix).padStart(8, "0")}-0000-4000-8000-${String(sequence).padStart(12, "0")}`;

const written = (sequence: number, position: number): PlacedMessage => ({
  _tag: "Message",
  id: uuid(3, sequence),
  channelId: generalId,
  sequence,
  position,
  clientMessageId: uuid(4, sequence),
  author: { _tag: "Person", userId: "grace", name: "Grace", image: null },
  text: `Message ${sequence}`,
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 27) + sequence * 1000),
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
});

const card = (sequence: number, position: number): PlacedMessage => ({
  ...written(sequence, position),
  text: "Shared a doc: January board update",
  docShared: { docId: uuid(9, 1), title: "January board update", role: "view" },
});

const newestOf = (messages: ReadonlyArray<PlacedMessage>) =>
  newestPageStretch({
    _tag: "MessagePage",
    messages,
    latestSequence: messages.at(-1)?.sequence ?? 0,
    latestPosition: messages.at(-1)?.position ?? 0,
    latestChange: 0,
    hasMore: false,
  });

const openFile = (messageRetention: "forever" | "7d" = "forever") => {
  const filePath = prepareCacheFile(makeCacheFolder(), cacheFileName(ada));
  const database = openCacheDatabase(filePath);
  database.replaceWorkspaces([
    { id: engine, name: "Analytical Engine", role: "member", messageRetention },
  ]);
  database.replaceChannels(engine, [general], []);
  return database;
};

describe("a doc card in the cache", () => {
  it("reads back as the card, with no event", () => {
    const database = openFile();
    database.saveMessages(engine, generalId, newestOf([written(1, 1), card(2, 2)]));
    const read = cachedMessages(database.newestMessages(engine, generalId, 50));
    assert.deepStrictEqual(
      read.map((message) => [message.event, message.docShared]),
      [
        [null, undefined],
        [null, { docId: uuid(9, 1), title: "January board update", role: "view" }],
      ],
    );
    database.close();
  });

  it("keeps its run past the retention cutoff, as the server keeps the card", () => {
    const database = openFile("7d");
    database.saveMessages(engine, generalId, newestOf([card(1, 50), written(2, 150)]));
    assert.deepStrictEqual(
      database.dropRunsPastRetention(engine, (keep) => (keep === "forever" ? undefined : 100)),
      [],
    );
    assert.lengthOf(cachedMessages(database.newestMessages(engine, generalId, 50)), 2);
    database.close();
  });

  it("reaches the window as a card nobody can edit", () => {
    const own = { _tag: "Person", userId: "ada", name: "Ada", image: null } as const;
    const view = toMessageView({ ...card(1, 1), author: own }, "ada");
    assert.deepStrictEqual(view.docShared, {
      docId: uuid(9, 1),
      title: "January board update",
      role: "view",
    });
    assert.isFalse(view.canEdit);
  });
});

import { assert, describe, it } from "@effect/vitest";
import type { ChannelView, WorkspaceView } from "@zeke/shared";
import { DateTime } from "effect";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { openCacheDatabase } from "../src/main/cache/cacheDatabase.ts";
import { cacheFileName, prepareCacheFile } from "../src/main/cache/cacheFiles.ts";
import { cacheLayoutVersion } from "../src/main/cache/cacheMigrations.ts";
import { makeCacheFolder, removeCacheFolders, toLayout25 } from "./cacheFakes.ts";

/**
 * A channel's details (description, archived, created) in the local cache:
 * kept beside the channel on a real SQLite file, and a file from before
 * them brought up with its channels intact.
 */

afterEach(removeCacheFolders);

const ada = "adaUserId0000000000000000000000a";
const engine = "00000000-0000-4000-8000-000000000001";
const designId = "20000000-0000-4000-8000-000000000002";
const loungeId = "20000000-0000-4000-8000-000000000003";

const workspace: WorkspaceView = { id: engine, name: "Analytical Engine", role: "member" };

const channel = (id: string, name: string): ChannelView => ({
  id,
  name,
  visibility: "public",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
});

const openFresh = () => {
  const filePath = prepareCacheFile(makeCacheFolder(), cacheFileName(ada));
  const database = openCacheDatabase(filePath);
  database.replaceWorkspaces([workspace]);
  return { filePath, database };
};

describe("a channel's details in the cache", () => {
  it("keeps a description, archived time, created time, and creator name", () => {
    const { database } = openFresh();
    const design: ChannelView = {
      ...channel(designId, "design"),
      description: "Mockups and reviews",
      archivedAt: DateTime.makeUnsafe("2026-12-01T10:00:00.000Z"),
      createdAt: DateTime.makeUnsafe("2026-11-01T09:00:00.000Z"),
      createdByName: "Grace Hopper",
    };
    database.replaceChannels(engine, [design], []);

    const [kept] = database.channels(engine);
    assert.strictEqual(kept?.description, "Mockups and reviews");
    assert.strictEqual(kept?.createdByName, "Grace Hopper");
    assert.strictEqual(
      kept?.archivedAt === undefined || kept.archivedAt === null
        ? null
        : DateTime.formatIso(kept.archivedAt),
      "2026-12-01T10:00:00.000Z",
    );
    assert.strictEqual(
      kept?.createdAt === undefined ? null : DateTime.formatIso(kept.createdAt),
      "2026-11-01T09:00:00.000Z",
    );
    database.close();
  });

  it("keeps a missing description and creator as none", () => {
    const { database } = openFresh();
    database.replaceChannels(
      engine,
      [
        {
          ...channel(designId, "design"),
          description: null,
          archivedAt: null,
          createdByName: null,
        },
      ],
      [],
    );

    const [kept] = database.channels(engine);
    assert.strictEqual(kept?.description, null);
    assert.strictEqual(kept?.archivedAt, null);
    assert.strictEqual(kept?.createdByName, null);
    database.close();
  });

  it("leaves the details out for a channel listed without them", () => {
    const { filePath, database } = openFresh();
    database.replaceChannels(engine, [channel(loungeId, "lounge")], []);

    const [kept] = database.channels(engine);
    assert.deepStrictEqual(kept, channel(loungeId, "lounge"));
    database.close();
    const raw = new DatabaseSync(filePath);
    assert.strictEqual(raw.prepare("SELECT details FROM channels").get()?.["details"], null);
    raw.close();
  });

  it("replaces the details when the channel is listed again", () => {
    const { database } = openFresh();
    database.replaceChannels(
      engine,
      [{ ...channel(designId, "design"), description: "Old words" }],
      [],
    );
    database.replaceChannels(
      engine,
      [{ ...channel(designId, "design"), description: "New words" }],
      [],
    );

    assert.strictEqual(database.channels(engine)[0]?.description, "New words");
    database.close();
  });

  it("brings a file of layout 25 up, keeping its channels", () => {
    const { filePath, database } = openFresh();
    database.replaceChannels(engine, [channel(designId, "design")], []);
    database.close();
    toLayout25(filePath);

    const after = openCacheDatabase(filePath);
    assert.deepStrictEqual(after.channels(engine), [channel(designId, "design")]);
    after.replaceChannels(engine, [{ ...channel(designId, "design"), description: "Mockups" }], []);
    assert.strictEqual(after.channels(engine)[0]?.description, "Mockups");
    after.close();
    const raw = new DatabaseSync(filePath);
    assert.strictEqual(
      raw.prepare("PRAGMA user_version").get()?.["user_version"],
      cacheLayoutVersion,
    );
    raw.close();
  });
});

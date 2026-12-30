import { DatabaseSync } from "node:sqlite";
import {
  Channel as SharedChannel,
  channelPinsPath,
  Message as SharedMessage,
  messagePinPath,
  messageSavePath,
  PinMessageResult as SharedPinMessageResult,
  PinnedMessagesList as SharedPinnedMessagesList,
  readLiveNotice as sharedReadLiveNotice,
  SavedItem as SharedSavedItem,
  savedItemPath,
  SavedItemsDueCount as SharedSavedItemsDueCount,
  savedItemsDueCountPath,
  SavedItemsList as SharedSavedItemsList,
  SearchResults as SharedSearchResults,
  workspaceSavedItemsPath,
  workspaceSearchPath,
  writeLiveNotice,
} from "@zeke/shared";
import { messageNotPinnableRefusal, pinLimitRefusal } from "@zeke/shared/pinRules";
import { savedItemNotFoundRefusal, savedReminderRefusals } from "@zeke/shared/savedItemRules";
import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/lib/apiClient.ts";
import { cacheMigrations, openCacheDb } from "../src/lib/cacheDb.ts";
import { pinFailureSentence, savedFailureSentence } from "../src/lib/failureCopy.ts";
import { readLiveNotice } from "../src/lib/liveNotices.ts";
import {
  isMarkable,
  pinActionOf,
  pinnedBarLabel,
  pinnedExcerpt,
  pinnedLine,
  pinningOf,
  shortDayLabel,
} from "../src/lib/pinsModel.ts";
import { messageTargetPath, pushTargetOf, pushTargetPath } from "../src/lib/pushNotifications.ts";
import {
  customReminderCheck,
  customReminderInstant,
  defaultCustomReminder,
  reminderAllowed,
  reminderInstant,
  reminderLabel,
  reminderPresets,
  savedActionsOf,
  savedButtonLabel,
  savedEmptyText,
  savedRowOf,
  savedTabOptions,
  snoozedReminder,
} from "../src/lib/savedItemsModel.ts";
import {
  readChannel,
  readConversation,
  readMessage,
  readPinMessageResult,
  readPinnedMessagesList,
  readSavedItem,
  readSavedItemsDueCount,
  readSavedItemsList,
  readSearchResults,
  type SavedItem,
} from "../src/lib/wire.ts";
import { messagesOfRows, saveMessages, withPin, withSaved } from "../src/state/chatServices.ts";
import { localTime, messageBody, person, uuidOf } from "./chatSamples.ts";
import { acmeWorkspace, ada, bram, fakeFetch, json, nodeSqliteDriver, noWait } from "./fakes.ts";
import { pinBody, pinnedItemBody, savedItemBody } from "./pinsAndSavedSamples.ts";
import { bramDm, generalChannel } from "./shellSamples.ts";

const sharedDecodes = (schema: Schema.Decoder<unknown>, encoded: unknown) =>
  Option.isSome(Schema.decodeUnknownOption(schema)(encoded));

const channelId = generalChannel.id;
const workspaceId = acmeWorkspace.id;

/** A path as the client asks it of the server. */
const served = (path: string) => `https://work.zeke.so${path}`;

/** A local date as the server writes an instant. */
const isoOf = (date: Date) => date.toISOString();

const counts = { inProgress: 2, archived: 1, completed: 0, due: 1 };

describe("a message an agent sent as its author", () => {
  it("reads as the shared Schema does, and is kept as it was read", () => {
    const body = messageBody(1, { sentByAgent: "Claude Code" });
    expect(sharedDecodes(SharedMessage, body)).toBe(true);
    const message = readMessage(body);
    expect(message?.sentByAgent).toBe("Claude Code");
    // The phone's cache holds the message as JSON and reads it back the same way.
    expect(readMessage(JSON.parse(JSON.stringify(message)))).toEqual(message);
    expect(readMessage(messageBody(2))?.sentByAgent).toBeUndefined();
  });
});

describe("pins and saved items on the wire", () => {
  it("reads a message's pin and saved mark as the shared Schema does", () => {
    const body = messageBody(1, { pinned: pinBody, isSaved: true });
    expect(sharedDecodes(SharedMessage, body)).toBe(true);
    expect(readMessage(body)).toMatchObject({ pinned: pinBody, isSaved: true });
    // Not pinned, saved only as `true`.
    const plain = readMessage(messageBody(2, { pinned: null, isSaved: false }));
    expect(plain === undefined ? undefined : "pinned" in plain).toBe(false);
    expect(plain === undefined ? undefined : "isSaved" in plain).toBe(false);
    // A pin that is not one refuses the message, as the Schema does.
    const broken = messageBody(3, { pinned: { pinnedByUserId: 3, pinnedAt: "x" } });
    expect({ shared: sharedDecodes(SharedMessage, broken), app: readMessage(broken) }).toEqual({
      shared: false,
      app: undefined,
    });
  });

  it("reads a channel's and a conversation's count of pins", () => {
    const channel = { ...generalChannel, pinnedCount: 3 };
    expect(sharedDecodes(SharedChannel, channel)).toBe(
      sharedDecodes(SharedChannel, generalChannel),
    );
    expect(readChannel(channel)?.pinnedCount).toBe(3);
    expect(readChannel(generalChannel)?.pinnedCount).toBeUndefined();
    expect(readChannel({ ...generalChannel, pinnedCount: -1 })).toBeUndefined();
    expect(readConversation({ ...bramDm, pinnedCount: 2 })?.pinnedCount).toBe(2);
  });

  it("reads a search hit's Pinned", () => {
    const hit = {
      _tag: "SearchMessageHit",
      messageId: uuidOf(1, 1),
      sequence: 1,
      parentMessageId: null,
      channelId,
      channelKind: "channel",
      channelName: "general",
      channelVisibility: "public",
      people: [],
      slackPeople: [],
      author: person(bram),
      slackAuthor: null,
      excerpt: "Ship it",
      excerptCutBefore: false,
      excerptCut: false,
      createdAt: localTime(9),
      replyCount: 0,
      fileCount: 0,
      hasLink: false,
      isPinned: true,
    };
    const results = { _tag: "SearchResults", tab: "messages", hits: [hit], nextCursor: null };
    expect(sharedDecodes(SharedSearchResults, results)).toBe(true);
    expect(readSearchResults(results)?.hits[0]).toMatchObject({ isPinned: true });
  });

  it("reads pins, pin answers and saved items as the shared Schemas do", () => {
    const list = {
      _tag: "PinnedMessagesList",
      items: [pinnedItemBody(1), pinnedItemBody(2, { parentMessageId: uuidOf(9, 1) })],
      totalCount: 2,
      nextCursor: null,
    };
    const result = { _tag: "PinMessageResult", pinned: true, pinnedCount: 2, pin: pinBody };
    const unpinned = { _tag: "PinMessageResult", pinned: false, pinnedCount: 1, pin: null };
    const savedList = {
      _tag: "SavedItemsList",
      items: [savedItemBody(1, { remindAt: localTime(15), isDue: true }), savedItemBody(2)],
      counts,
      nextCursor: "2026-12-09T15:00:00.000Z~2026-12-09T11:02:00.000Z~x",
    };
    const due = { _tag: "SavedItemsDueCount", dueCount: 1, inProgressCount: 2 };
    const samples: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      [SharedPinnedMessagesList, list, readPinnedMessagesList],
      [SharedPinMessageResult, result, readPinMessageResult],
      [SharedPinMessageResult, unpinned, readPinMessageResult],
      [SharedSavedItem, savedItemBody(3), readSavedItem],
      [SharedSavedItemsList, savedList, readSavedItemsList],
      [SharedSavedItemsDueCount, due, readSavedItemsDueCount],
    ];
    for (const [schema, sample, read] of samples) {
      expect({ shared: sharedDecodes(schema, sample), app: read(sample) !== undefined }).toEqual({
        shared: true,
        app: true,
      });
    }
    expect(readPinnedMessagesList(list)?.items[1]?.parentMessageId).toBe(uuidOf(9, 1));
    expect(readSavedItemsList(savedList)?.items[0]).toMatchObject({ isDue: true });
    // What the Schemas refuse, the app refuses too.
    const refused: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      [SharedSavedItem, savedItemBody(4, { status: "snoozed" }), readSavedItem],
      [SharedSavedItem, savedItemBody(4, { remindAt: "soon" }), readSavedItem],
      [SharedPinnedMessagesList, { ...list, totalCount: -1 }, readPinnedMessagesList],
      [SharedSavedItemsList, { ...savedList, counts: { ...counts, due: "1" } }, readSavedItemsList],
    ];
    for (const [schema, sample, read] of refused) {
      expect({ shared: sharedDecodes(schema, sample), app: read(sample) }).toEqual({
        shared: false,
        app: undefined,
      });
    }
  });

  it("reads PinsChanged and SavedItemsChanged as the room writes them", () => {
    const notices = [
      { _tag: "PinsChanged", channelId, pinnedCount: 4 },
      { _tag: "SavedItemsChanged", dueCount: 2, remindedItemId: uuidOf(1, 5) },
      { _tag: "SavedItemsChanged", dueCount: 0, remindedItemId: null },
    ] as const;
    for (const notice of notices) {
      const text = writeLiveNotice(notice);
      expect(readLiveNotice(text)).toEqual(notice);
      expect(sharedReadLiveNotice(text)).toMatchObject(notice);
    }
    expect(
      readLiveNotice(JSON.stringify({ _tag: "PinsChanged", channelId, pinnedCount: -1 })),
    ).toBeUndefined();
    expect(
      readLiveNotice(JSON.stringify({ _tag: "SavedItemsChanged", dueCount: 1 })),
    ).toBeUndefined();
  });

  it("reads MessageDraftChanged as the room writes it", () => {
    const draftId = uuidOf(1, 6);
    const updatedAt = "2026-12-01T10:00:00.123Z";
    for (const [written, read] of [
      [DateTime.makeUnsafe(updatedAt), updatedAt],
      [null, null],
    ] as const) {
      const text = writeLiveNotice({ _tag: "MessageDraftChanged", draftId, updatedAt: written });
      expect(readLiveNotice(text)).toEqual({
        _tag: "MessageDraftChanged",
        draftId,
        updatedAt: read,
      });
    }
    expect(
      readLiveNotice(JSON.stringify({ _tag: "MessageDraftChanged", draftId, updatedAt: "now" })),
    ).toBeUndefined();
  });

  it("asks the paths the shared helpers write", async () => {
    const { fetch, requests } = fakeFetch(() => json(500, {}));
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch,
      sleep: noWait,
      getRetries: 0,
    });
    const messageId = uuidOf(1, 1);
    const itemId = uuidOf(1, 5);
    await api.listChannelPins("t", workspaceId, channelId, { limit: 100, cursor: "a~b" });
    await api.setMessagePinned("t", workspaceId, channelId, messageId, true);
    await api.setMessagePinned("t", workspaceId, channelId, messageId, false);
    await api.saveMessage("t", workspaceId, channelId, messageId, "2026-12-10T09:00:00Z");
    await api.saveMessage("t", workspaceId, channelId, messageId, null);
    await api.unsaveMessage("t", workspaceId, channelId, messageId);
    await api.listSavedItems("t", workspaceId, {
      status: "archived",
      remindersOnly: true,
      limit: 50,
      cursor: "c",
    });
    await api.listSavedItems("t", workspaceId);
    await api.savedItemsDueCount("t", workspaceId);
    await api.updateSavedItem("t", workspaceId, itemId, { status: "completed" });
    await api.deleteSavedItem("t", workspaceId, itemId);
    await api.searchWorkspace("t", workspaceId, { channelId, pinned: true });
    const asked = requests.map(({ method, url }) => `${method} ${url}`);
    expect(asked.pop()).toBe(
      `GET ${served(workspaceSearchPath(workspaceId, { channelId, pinned: true }))}&kinds=doc,slides,sheets,whiteboard`,
    );
    expect(asked).toEqual([
      `GET ${served(channelPinsPath(workspaceId, channelId, { limit: 100, cursor: "a~b" }))}`,
      `PUT ${served(messagePinPath(workspaceId, channelId, messageId))}`,
      `DELETE ${served(messagePinPath(workspaceId, channelId, messageId))}`,
      `PUT ${served(messageSavePath(workspaceId, channelId, messageId))}`,
      `PUT ${served(messageSavePath(workspaceId, channelId, messageId))}`,
      `DELETE ${served(messageSavePath(workspaceId, channelId, messageId))}`,
      `GET ${served(workspaceSavedItemsPath(workspaceId, { status: "archived", remindersOnly: true, limit: 50, cursor: "c" }))}`,
      `GET ${served(workspaceSavedItemsPath(workspaceId))}`,
      `GET ${served(savedItemsDueCountPath(workspaceId))}`,
      `PATCH ${served(savedItemPath(workspaceId, itemId))}`,
      `DELETE ${served(savedItemPath(workspaceId, itemId))}`,
    ]);
    // Every write says JSON, the server's CSRF rule, even with no body.
    expect(
      requests
        .filter(({ method }) => method !== "GET")
        .every(({ headers }) => headers["content-type"] === "application/json"),
    ).toBe(true);
    expect(requests.map(({ body }) => body)).toContain('{"remindAt":"2026-12-10T09:00:00Z"}');
    expect(requests[4]?.body).toBe("{}");
  });

  it("words pin and saved refusals calmly, in the shared refusals' words", () => {
    expect(pinFailureSentence({ kind: "refused", tag: "PinLimitReached", status: 409 })).toBe(
      pinLimitRefusal,
    );
    expect(pinFailureSentence({ kind: "refused", tag: "MessageNotPinnable", status: 400 })).toBe(
      messageNotPinnableRefusal,
    );
    expect(
      pinFailureSentence({ kind: "refused", tag: "WorkspaceActionNotAllowed", status: 403 }),
    ).toMatch(/Join this channel/);
    expect(pinFailureSentence({ kind: "refused", tag: "ChannelArchived", status: 403 })).toMatch(
      /archived/,
    );
    expect(savedFailureSentence({ kind: "refused", tag: "SavedItemNotFound", status: 404 })).toBe(
      savedItemNotFoundRefusal,
    );
  });
});

describe("pins and saved marks in the cache", () => {
  const place = { accountId: ada.id, workspaceId, channelId };

  it("upgrades a cache from before pins in place, its rows reading unpinned and unsaved", async () => {
    const database = new DatabaseSync(":memory:");
    const driver = nodeSqliteDriver(database);
    // The schema as the app before pins left it.
    for (const [index, migration] of cacheMigrations.slice(0, -1).entries()) {
      database.exec(migration);
      database.exec(`PRAGMA user_version = ${index + 1}`);
    }
    database
      .prepare(
        `INSERT INTO messages (account_id, workspace_id, channel_id, sequence, message_id, position,
           parent_message_id, payload) VALUES (?, ?, ?, 1, ?, 1, NULL, ?)`,
      )
      .run(ada.id, workspaceId, channelId, uuidOf(1, 1), JSON.stringify(messageBody(1)));
    database
      .prepare(
        `INSERT INTO channels (account_id, workspace_id, channel_id, position, kind, name, payload)
         VALUES (?, ?, ?, 0, 'channel', 'general', ?)`,
      )
      .run(ada.id, workspaceId, channelId, JSON.stringify(generalChannel));
    const cache = await openCacheDb(driver);
    expect(await cache.schemaVersion()).toBe(cacheMigrations.length);
    const rows = await cache.listMessages(place, { limit: 10 });
    expect(rows).toMatchObject([{ messageId: uuidOf(1, 1), pinned: null, isSaved: false }]);
    expect(messagesOfRows(rows)[0]?.text).toBe("Message 1");
    expect((await cache.listChannels(ada.id, workspaceId))[0]?.pinnedCount).toBe(0);
  });

  it("keeps a message's pin and saved mark in their columns, the payload without them", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    const message = readMessage(messageBody(1, { pinned: pinBody, isSaved: true }));
    if (message === undefined) {
      throw new Error("The sample is not a message.");
    }
    await saveMessages(cache, place, [message]);
    const [row] = await cache.listMessages(place, { limit: 1 });
    expect(row?.isSaved).toBe(true);
    expect(JSON.parse(row?.pinned ?? "null")).toEqual(pinBody);
    expect(row?.payload.includes("isSaved")).toBe(false);
    expect(messagesOfRows(row === undefined ? [] : [row])[0]).toMatchObject({
      pinned: pinBody,
      isSaved: true,
    });
    // A later copy, unpinned and unsaved, clears both.
    await saveMessages(cache, place, [withSaved(withPin(message, null), false)]);
    expect(messagesOfRows(await cache.listMessages(place, { limit: 1 }))[0]).not.toHaveProperty(
      "pinned",
    );
  });

  it("marks a cached message saved or not with its channel closed, never a tombstone", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    const live = readMessage(messageBody(1));
    const tombstone = readMessage(
      messageBody(2, {
        deletedAt: localTime(12),
        text: "",
        thread: {
          replyCount: 1,
          lastReplyAt: localTime(12),
          lastReplySequence: 3,
        },
      }),
    );
    if (live === undefined || tombstone === undefined) {
      throw new Error("The samples are not messages.");
    }
    await saveMessages(cache, place, [live, tombstone]);
    expect(await cache.setMessageSaved(ada.id, live.id, true)).toBe(true);
    expect(await cache.setMessageSaved(ada.id, live.id, true)).toBe(false);
    expect(await cache.setMessageSaved(ada.id, tombstone.id, true)).toBe(false);
    // Another account's copy is never touched.
    expect(await cache.setMessageSaved(bram.id, live.id, true)).toBe(false);
    const byId = new Map(
      messagesOfRows(await cache.listMessages(place, { limit: 10 })).map((each) => [each.id, each]),
    );
    expect(byId.get(live.id)?.isSaved).toBe(true);
    expect(byId.get(tombstone.id)?.isSaved).toBeUndefined();
    // A saved tombstone from the server is still never marked.
    await saveMessages(cache, place, [{ ...tombstone, isSaved: true }]);
    expect((await cache.getMessage(ada.id, tombstone.id))?.isSaved).toBe(false);
    expect(await cache.setMessageSaved(ada.id, live.id, false)).toBe(true);
    expect((await cache.getMessage(ada.id, live.id))?.isSaved).toBe(false);
  });

  it("keeps a channel's count of pins, moved in place", async () => {
    const cache = await openCacheDb(nodeSqliteDriver());
    await cache.replaceChannels(ada.id, workspaceId, [
      {
        id: channelId,
        kind: "channel",
        name: "general",
        topic: null,
        unreadCount: 0,
        mentionCount: 0,
        isFavorite: false,
        isSlackLinked: false,
        isExternal: false,
        notify: null,
        payload: JSON.stringify(generalChannel),
        latestSequence: 0,
        lastReadSequence: null,
        isHidden: false,
        pinnedCount: 2,
      },
    ]);
    await cache.updateChannelPinnedCount(ada.id, workspaceId, channelId, 5);
    expect((await cache.listChannels(ada.id, workspaceId))[0]?.pinnedCount).toBe(5);
  });
});

describe("pins model", () => {
  const now = new Date(2026, 11, 9, 13).getTime();

  it("lets whoever is in a place pin, and owners and admins also unpin a channel's", () => {
    const base = { isMember: true, isArchived: false, role: "member" as const, isChannel: true };
    expect(pinningOf({ ...base, channelName: "design" })).toEqual({
      canPin: true,
      canUnpin: true,
      placeLabel: "#design",
    });
    expect(pinningOf({ ...base, isArchived: true, channelName: "design" })).toMatchObject({
      canPin: false,
      canUnpin: false,
    });
    expect(pinningOf({ ...base, isMember: false, channelName: "design" })).toMatchObject({
      canPin: false,
      canUnpin: false,
    });
    expect(
      pinningOf({ ...base, isMember: false, role: "admin", channelName: "design" }),
    ).toMatchObject({ canPin: false, canUnpin: true });
    expect(
      pinningOf({ ...base, isMember: true, isChannel: false, role: "guest", channelName: null }),
    ).toEqual({ canPin: true, canUnpin: true, placeLabel: "conversation" });
  });

  it("offers Pin and Unpin only on written messages the person may change", () => {
    const pinning = { canPin: true, canUnpin: false, placeLabel: "#general" };
    const message = readMessage(messageBody(1));
    if (message === undefined) {
      throw new Error("The sample is not a message.");
    }
    expect(pinActionOf(message, pinning)).toEqual({ pinned: false, label: "Pin to #general" });
    // Unpinning is someone else's call here.
    expect(pinActionOf({ ...message, pinned: pinBody }, pinning)).toBeNull();
    expect(
      pinActionOf({ ...message, pinned: pinBody }, { ...pinning, canUnpin: true })?.label,
    ).toBe("Unpin from #general");
    expect(pinActionOf({ ...message, deletedAt: localTime(12) }, pinning)).toBeNull();
    const event = {
      ...message,
      event: { _tag: "SlackLinked" as const, slackChannelName: "general" },
    };
    expect(isMarkable(event)).toBe(false);
    expect(pinActionOf(event, pinning)).toBeNull();
    expect(pinActionOf(message, null)).toBeNull();
  });

  it("words the pinned bar, eyebrow and cards", () => {
    expect(pinnedBarLabel(undefined)).toBeNull();
    expect(pinnedBarLabel(0)).toBeNull();
    expect(pinnedBarLabel(3)).toBe("3 pinned");
    expect(pinnedLine(pinBody, now)).toBe("Pinned by Ada · Today");
    expect(pinnedLine({ ...pinBody, pinnedByName: null }, now)).toBe("Pinned · Today");
    expect(shortDayLabel(new Date(2026, 10, 3).getTime(), now)).toBe("Nov 3");
    expect(shortDayLabel(new Date(2025, 10, 3).getTime(), now)).toBe("Nov 3, 2025");
    const item = readPinnedMessagesList({
      _tag: "PinnedMessagesList",
      items: [pinnedItemBody(1, { text: "<@adaUser01> ship   it" })],
      totalCount: 1,
      nextCursor: null,
    })?.items[0];
    if (item === undefined) {
      throw new Error("The sample is not a pin.");
    }
    expect(pinnedExcerpt(item, (userId) => (userId === ada.id ? ada.name : undefined))).toMatch(
      /ship it$/,
    );
    expect(
      pinnedExcerpt(
        { ...item, text: "", docShared: { docId: uuidOf(1, 7), title: "Plan", role: "view" } },
        () => undefined,
      ),
    ).toBe("Shared a doc: Plan");
  });
});

const member = (id: string, name: string) => ({
  userId: id,
  name,
  image: null,
  isInWorkspace: true,
});

const offered = (status: SavedItem["status"], remindAt: string | null) =>
  savedActionsOf({ status, remindAt }).map(({ label }) => label);

describe("reminders and the Saved list", () => {
  // A Wednesday afternoon, in the phone's time zone.
  const now = new Date(2026, 11, 9, 14, 30);

  it("offers the quick choices from now, each one the server takes", () => {
    const at = Object.fromEntries(reminderPresets.map((preset) => [preset.key, preset.at(now)]));
    expect(at["20m"]?.getTime()).toBe(now.getTime() + 20 * 60_000);
    expect(at["1h"]?.getTime()).toBe(now.getTime() + 3_600_000);
    expect(at["tomorrow"]).toEqual(new Date(2026, 11, 10, 9));
    expect(at["monday"]).toEqual(new Date(2026, 11, 14, 9));
    // On a Monday, next Monday is a week away.
    const monday = reminderPresets.find((preset) => preset.key === "monday");
    expect(monday?.at(new Date(2026, 11, 14, 8))).toEqual(new Date(2026, 11, 21, 9));
    for (const preset of reminderPresets) {
      expect(reminderAllowed(reminderInstant(preset.at(now)), now.getTime())).toBe(true);
    }
    expect(reminderInstant(new Date(Date.UTC(2026, 11, 9, 9, 0, 0, 500)))).toBe(
      "2026-12-09T09:00:00Z",
    );
  });

  it("starts a custom reminder at the next whole hour, 23:xx rolling to tomorrow", () => {
    expect(defaultCustomReminder(now)).toEqual({ day: "2026-12-09", time: "15:00" });
    expect(defaultCustomReminder(new Date(2026, 11, 31, 23, 40))).toEqual({
      day: "2027-01-01",
      time: "00:00",
    });
  });

  it("reads a custom date and time, refusing what is no calendar time", () => {
    expect(customReminderInstant("2026-12-10", "09:30")).toBe(
      reminderInstant(new Date(2026, 11, 10, 9, 30)),
    );
    for (const [day, time] of [
      ["2026-02-31", "09:00"],
      ["2026-13-01", "09:00"],
      ["2026-12-10", "24:00"],
      ["2026-12-10", "09:60"],
      ["0000-01-01", "09:00"],
      ["10000-01-01", "09:00"],
      ["tomorrow", "9"],
    ] as const) {
      expect({ day, time, at: customReminderInstant(day, time) }).toEqual({ day, time, at: null });
    }
    const nowMs = now.getTime();
    expect(customReminderCheck("2026-12-10", "09:00", nowMs)).toMatchObject({ ok: true });
    expect(customReminderCheck("2026-12-09", "09:00", nowMs)).toEqual({
      ok: false,
      problem: savedReminderRefusals["in-the-past"],
    });
    expect(customReminderCheck("2028-01-01", "09:00", nowMs)).toEqual({
      ok: false,
      problem: savedReminderRefusals["too-far"],
    });
    expect(customReminderCheck("2026-02-31", "09:00", nowMs)).toMatchObject({ ok: false });
  });

  it("words a reminder by how near it is", () => {
    const nowMs = now.getTime();
    expect(reminderLabel(isoOf(new Date(2026, 11, 9, 16)), false, nowMs)).toBe("Today, 4:00 PM");
    expect(reminderLabel(isoOf(new Date(2026, 11, 10, 9)), false, nowMs)).toBe("Tomorrow, 9:00 AM");
    expect(reminderLabel(isoOf(new Date(2026, 11, 17, 9)), false, nowMs)).toBe("Dec 17, 9:00 AM");
    expect(reminderLabel(isoOf(new Date(2026, 11, 9, 11)), true, nowMs)).toBe("Due 11:00 AM");
    expect(reminderLabel(isoOf(new Date(2026, 11, 3, 11)), true, nowMs)).toBe(
      "Due Dec 3, 11:00 AM",
    );
    expect(snoozedReminder(nowMs)).toBe(reminderInstant(new Date(nowMs + 3_600_000)));
  });

  it("words each row, its tabs with the number, and an empty list", () => {
    const direct = { channelKind: "conversation", channelName: null, channelVisibility: "private" };
    const items = [
      readSavedItem(savedItemBody(1, { remindAt: localTime(12), isDue: true })),
      readSavedItem(savedItemBody(2, { remindAt: localTime(18) })),
      readSavedItem(
        savedItemBody(3, {
          ...direct,
          people: [member(ada.id, "Ada"), member("bramUser02", "Bram")],
          parentMessageId: uuidOf(9, 1),
          replyCount: 0,
          fileCount: 2,
        }),
      ),
      readSavedItem(
        savedItemBody(4, {
          ...direct,
          people: [member(ada.id, "Ada"), member("bramUser02", "Bram"), member("c", "Cleo")],
        }),
      ),
    ].filter((item): item is SavedItem => item !== undefined);
    const context = { viewerId: ada.id, now: now.getTime(), nameOf: () => undefined };
    const [due, upcoming, dm, group] = items.map((item) => savedRowOf(item, context));
    expect(due).toMatchObject({
      place: "#general",
      author: "Bram",
      title: "Bram in #general",
      reminder: { tone: "overdue", label: "Due 12:00 PM" },
    });
    expect(due?.accessibilityLabel).toMatch(/^Bram, #general, .*, Due 12:00 PM, /);
    expect(upcoming?.reminder).toMatchObject({ tone: "upcoming", label: "Today, 6:00 PM" });
    expect(upcoming?.accessibilityLabel).toContain("Reminder Today, 6:00 PM");
    expect(dm).toMatchObject({
      reminder: null,
      place: "Direct message",
      title: "Bram, direct message",
    });
    expect(dm?.accessibilityLabel).toContain("In a thread · 2 files");
    expect(group?.place).toBe("Bram, Cleo");

    expect(savedTabOptions({ ...counts, inProgress: 3 }).map(({ label }) => label)).toEqual([
      "In progress 3",
      "Completed",
      "Archived",
    ]);
    expect(savedTabOptions(null)[0]?.label).toBe("In progress");
    expect(savedEmptyText("in_progress", false).title).toBe("Nothing saved");
    expect(savedEmptyText("archived", true).title).toBe("No reminders set");
    expect(savedEmptyText("archived", false).title).toBe("No archived items");
    expect(savedEmptyText("completed", false).title).toBe("No completed items");
    expect(savedButtonLabel(4)).toBe("Saved, 4 in progress");
    expect(savedButtonLabel(0)).toBe("Saved");
  });

  it("offers what fits each row, completing first", () => {
    expect(offered("in_progress", null)).toEqual([
      "Complete",
      "Remind me…",
      "Archive",
      "Remove from Saved",
    ]);
    expect(offered("in_progress", localTime(18))).toEqual([
      "Complete",
      "Remind me…",
      "Snooze 1h",
      "Clear reminder",
      "Archive",
      "Remove from Saved",
    ]);
    expect(offered("completed", localTime(18))).toEqual(["Reopen", "Archive", "Remove from Saved"]);
    expect(offered("archived", null)).toEqual(["Move to In progress", "Remove from Saved"]);
  });
});

describe("a saved message's reminder push", () => {
  it("opens the message it is about, a reply in its thread", () => {
    // `saved_reminder` writes the same target keys as a message's push (`apnsClient.ts`).
    const top = pushTargetOf({ workspaceId, channelId, messageId: uuidOf(1, 1) });
    expect(top === undefined ? undefined : pushTargetPath(top)).toBe(
      `/channel/${channelId}?messageId=${uuidOf(1, 1)}`,
    );
    const reply = pushTargetOf({
      workspaceId,
      channelId,
      messageId: uuidOf(2, 1),
      parentMessageId: uuidOf(1, 1),
    });
    expect(reply === undefined ? undefined : pushTargetPath(reply)).toBe(
      `/channel/${channelId}/thread/${uuidOf(1, 1)}?messageId=${uuidOf(2, 1)}`,
    );
    expect(
      messageTargetPath({
        channelId,
        messageId: uuidOf(2, 1),
        parentMessageId: uuidOf(1, 1),
        sequence: 7,
      }),
    ).toBe(`/channel/${channelId}/thread/${uuidOf(1, 1)}?messageId=${uuidOf(2, 1)}&sequence=7`);
  });
});

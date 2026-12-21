import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import {
  channelPinsPath,
  Message,
  messagePinPath,
  messageSavePath,
  PinMessageResult,
  PinnedMessagesList,
  readLiveNotice,
  savedItemPath,
  SavedItemsDueCount,
  savedItemsDueCountPath,
  SavedItemsList,
  SaveMessageRequest,
  UpdateSavedItemRequest,
  workspaceSavedItemsPath,
  writeLiveNotice,
} from "../src/index.ts";
import {
  savedReminderNotificationContent,
  shouldNotifyForSavedReminder,
} from "../src/notificationRules.ts";
import {
  isSavedItemStatus,
  savedReminderMaxFutureDays,
  savedReminderProblemOf,
} from "../src/savedItemRules.ts";
import { canPinMessage, canUnpinMessage } from "../src/workspacePermissions.ts";

const workspaceId = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const channelId = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const messageId = "5d4c3b2a-1908-4f7e-8d6c-5b4a39281706";
const savedItemId = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";

describe("the pin and saved item paths", () => {
  it("live under the channel's message and the workspace", () => {
    const channel = `/api/workspaces/${workspaceId}/channels/${channelId}`;
    assert.strictEqual(channelPinsPath(workspaceId, channelId), `${channel}/pins`);
    assert.strictEqual(
      channelPinsPath(workspaceId, channelId, { limit: 10, cursor: "a|b" }),
      `${channel}/pins?limit=10&cursor=a%7Cb`,
    );
    assert.strictEqual(
      messagePinPath(workspaceId, channelId, messageId),
      `${channel}/messages/${messageId}/pin`,
    );
    assert.strictEqual(
      messageSavePath(workspaceId, channelId, messageId),
      `${channel}/messages/${messageId}/save`,
    );
    const saved = `/api/workspaces/${workspaceId}/saved`;
    assert.strictEqual(workspaceSavedItemsPath(workspaceId), saved);
    assert.strictEqual(
      workspaceSavedItemsPath(workspaceId, { status: "in_progress", remindersOnly: false }),
      saved,
    );
    assert.strictEqual(
      workspaceSavedItemsPath(workspaceId, {
        status: "completed",
        remindersOnly: true,
        limit: 5,
        cursor: "c",
      }),
      `${saved}?status=completed&remindersOnly=1&limit=5&cursor=c`,
    );
    assert.strictEqual(savedItemsDueCountPath(workspaceId), `${saved}/due-count`);
    assert.strictEqual(savedItemPath(workspaceId, savedItemId), `${saved}/${savedItemId}`);
  });
});

describe("the pin and saved item Schemas", () => {
  it("decode a pin's answer and a page of pins", () => {
    const pin = { pinnedByUserId: "u1", pinnedByName: "Ada", pinnedAt: "2026-12-01T10:00:00Z" };
    const result = Schema.decodeUnknownSync(PinMessageResult)({
      _tag: "PinMessageResult",
      pinned: true,
      pinnedCount: 3,
      pin,
    });
    assert.strictEqual(result.pinnedCount, 3);
    const page = Schema.decodeUnknownSync(PinnedMessagesList)({
      _tag: "PinnedMessagesList",
      items: [
        {
          id: messageId,
          channelId,
          sequence: 4,
          position: 9,
          parentMessageId: null,
          text: "ship it",
          mentions: null,
          author: { _tag: "Person", userId: "u2", name: "Linus", image: null },
          slackAuthor: null,
          createdAt: "2026-12-01T09:00:00Z",
          editedAt: null,
          replyCount: 0,
          files: [],
          docShared: null,
          ...pin,
          isSaved: false,
        },
      ],
      totalCount: 1,
      nextCursor: null,
    });
    assert.strictEqual(page.items[0]?.text, "ship it");
  });

  it("read a message from a server before pins as neither pinned nor saved", () => {
    const message = Schema.decodeUnknownSync(Message)({
      _tag: "Message",
      id: messageId,
      channelId,
      sequence: 1,
      clientMessageId: savedItemId,
      author: null,
      text: "hi",
      createdAt: "2026-12-01T09:00:00Z",
      event: null,
      thread: null,
      reply: null,
    });
    assert.strictEqual(message.pinned, undefined);
    assert.strictEqual(message.isSaved, undefined);
  });

  it("decode a page of saved items and the due count", () => {
    const page = Schema.decodeUnknownSync(SavedItemsList)({
      _tag: "SavedItemsList",
      items: [
        {
          _tag: "SavedItem",
          id: savedItemId,
          workspaceId,
          messageId,
          status: "in_progress",
          remindAt: "2026-12-02T09:00:00Z",
          remindedAt: null,
          isDue: false,
          savedAt: "2026-12-01T09:00:00Z",
          updatedAt: "2026-12-01T09:00:00Z",
          channelId,
          channelKind: "channel",
          channelName: "design",
          channelVisibility: "public",
          people: [],
          slackPeople: [],
          parentMessageId: null,
          sequence: 3,
          text: "look at this",
          author: null,
          slackAuthor: null,
          messageCreatedAt: "2026-12-01T08:00:00Z",
          replyCount: 0,
          fileCount: 0,
          docShared: null,
        },
      ],
      counts: { inProgress: 1, archived: 0, completed: 0, due: 0 },
      nextCursor: null,
    });
    assert.strictEqual(page.items[0]?.status, "in_progress");
    const due = Schema.decodeUnknownSync(SavedItemsDueCount)({
      _tag: "SavedItemsDueCount",
      dueCount: 2,
      inProgressCount: 5,
    });
    assert.strictEqual(due.dueCount, 2);
  });

  it("refuse a status that is not one, unstorable reminder years, and read a cleared reminder", () => {
    assert.throws(() => Schema.decodeUnknownSync(UpdateSavedItemRequest)({ status: "done" }));
    assert.throws(() =>
      Schema.decodeUnknownSync(SaveMessageRequest)({ remindAt: "0000-06-01T00:00:00.000Z" }),
    );
    assert.throws(() =>
      Schema.decodeUnknownSync(UpdateSavedItemRequest)({ remindAt: "+010000-01-01T00:00:00.000Z" }),
    );
    assert.deepStrictEqual(Schema.decodeUnknownSync(UpdateSavedItemRequest)({ remindAt: null }), {
      remindAt: null,
    });
    assert.deepStrictEqual(Schema.decodeUnknownSync(SaveMessageRequest)({}), {});
  });
});

describe("the saved item rules", () => {
  it("know the statuses", () => {
    assert.isTrue(isSavedItemStatus("archived"));
    assert.isFalse(isSavedItemStatus("done"));
  });

  it("take a reminder within a minute past and a year ahead, and nothing else", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    assert.strictEqual(savedReminderProblemOf("2026-12-01T13:00:00Z", now), undefined);
    assert.strictEqual(savedReminderProblemOf("2026-12-01T11:59:30Z", now), undefined);
    assert.strictEqual(savedReminderProblemOf("2026-12-01T11:58:00Z", now), "in-the-past");
    const tooFar = new Date(now + (savedReminderMaxFutureDays + 1) * 86_400_000).toISOString();
    assert.strictEqual(savedReminderProblemOf(tooFar, now), "too-far");
    assert.strictEqual(savedReminderProblemOf("tomorrow", now), "not-an-instant");
  });

  it("notify a reminder unless notifications are paused, worded by place", () => {
    assert.isTrue(shouldNotifyForSavedReminder({ paused: false }));
    assert.isFalse(shouldNotifyForSavedReminder({ paused: true }));
    const shown = savedReminderNotificationContent({
      showMessage: true,
      place: { kind: "channel", name: "design" },
      workspaceName: "Team",
      authorName: "Ada",
      text: "ship **it**",
      mentions: null,
    });
    assert.strictEqual(shown.title, "Reminder · # design");
    assert.strictEqual(shown.subtitle, "Team");
    assert.strictEqual(shown.body, "Ada: ship it");
    const hidden = savedReminderNotificationContent({
      showMessage: false,
      place: { kind: "conversation", isNotes: false },
      workspaceName: "Team",
      authorName: "Ada",
      text: "secret",
      mentions: null,
    });
    assert.deepStrictEqual(hidden, {
      title: "Reminder · DM",
      subtitle: "Team",
      body: "Saved message",
    });
  });
});

const unpin = (input: Partial<Parameters<typeof canUnpinMessage>[0]>) =>
  canUnpinMessage({
    isInChannel: false,
    isArchived: false,
    role: "member",
    kind: "channel",
    ...input,
  });

describe("who may pin", () => {
  it("lets whoever is in it pin and unpin, owners and admins unpin in channels, never archived", () => {
    assert.isTrue(canPinMessage({ isInChannel: true, isArchived: false }));
    assert.isFalse(canPinMessage({ isInChannel: false, isArchived: false }));
    assert.isFalse(canPinMessage({ isInChannel: true, isArchived: true }));
    assert.isTrue(unpin({ isInChannel: true, role: "guest" }));
    assert.isFalse(unpin({}));
    assert.isTrue(unpin({ role: "admin" }));
    assert.isTrue(unpin({ role: "owner" }));
    assert.isFalse(unpin({ role: "admin", kind: "conversation" }));
    assert.isFalse(unpin({ role: "admin", isArchived: true }));
  });
});

describe("the pin and saved item notices", () => {
  it("round-trip through the room's JSON", () => {
    const pins = { _tag: "PinsChanged" as const, channelId, pinnedCount: 2 };
    assert.deepStrictEqual(readLiveNotice(writeLiveNotice(pins)), pins);
    const saved = {
      _tag: "SavedItemsChanged" as const,
      dueCount: 1,
      remindedItemId: savedItemId,
    };
    assert.deepStrictEqual(readLiveNotice(writeLiveNotice(saved)), saved);
  });
});

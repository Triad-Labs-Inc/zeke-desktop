import { describe, expect, it } from "vitest";
import {
  conversationEntryOf,
  orderConversations,
  placeConversation,
} from "../src/lib/conversationEntry.ts";
import { type Conversation, readConversation, readMessagePage } from "../src/lib/wire.ts";
import { adaAuthor, messageBody, uuidOf } from "./chatSamples.ts";
import { ada, bram } from "./fakes.ts";
import { bramDm, groupConversation, notesConversation, slackDm } from "./shellSamples.ts";

const conversationOf = (body: unknown): Conversation => {
  const conversation = readConversation(body);
  if (conversation === undefined) {
    throw new Error("The sample conversation should read.");
  }
  return conversation;
};

const pageOf = (messages: ReadonlyArray<unknown>, latestSequence: number) => {
  const page = readMessagePage({ _tag: "MessagePage", messages, latestSequence, hasMore: false });
  if (page === undefined) {
    throw new Error("The sample page should read.");
  }
  return page;
};

const pair = conversationOf(bramDm);

const previewOf = (overrides: Record<string, unknown>, conversation = pair) =>
  conversationEntryOf(conversation, pageOf([messageBody(3, overrides)], 3), ada.id)
    ?.lastEntryPreview;

const entryOf = (messages: ReadonlyArray<unknown>, latest: number) =>
  conversationEntryOf(pair, pageOf(messages, latest), ada.id);

describe("conversationEntryOf", () => {
  it("says a message's words as the server's list does", () => {
    expect(previewOf({ text: `**Hi**\n\n<@${bram.id}> and <@nobody>`, author: adaAuthor })).toEqual(
      {
        kind: "message",
        text: "Hi @Bram and @unknown",
        authorName: "Ada",
        isSelf: true,
      },
    );
    expect(previewOf({ text: "word ".repeat(400) })?.text).toHaveLength(160);
    // Only its first 1,000 characters are looked at, an emoji counted as one.
    expect(previewOf({ text: "\n".repeat(990) + "😀".repeat(12) })?.text).toBe("😀".repeat(10));
    expect(previewOf({ text: "Hi", author: null })?.authorName).toBeNull();
  });

  it("counts the files of a message without words", () => {
    const file = {
      id: uuidOf(1, 7),
      name: "plan.pdf",
      size: 10,
      kind: null,
      width: null,
      height: null,
      hasPreview: false,
    };
    expect(previewOf({ text: "", files: [file] })).toMatchObject({
      kind: "file",
      text: "Shared a file",
    });
    expect(previewOf({ text: "", files: [file, { ...file, id: uuidOf(2, 7) }] })?.text).toBe(
      "Shared 2 files",
    );
    expect(previewOf({ text: "The plan", files: [file] })?.text).toBe("The plan");
  });

  it("names a Slack-only author and mention", () => {
    const slackAuthor = {
      slackPersonId: "U123",
      name: "Lin",
      kind: "person",
      company: "Globex",
      hasPicture: false,
    };
    expect(
      previewOf(
        { text: "Thanks <@U123>", author: null, slackAuthor, fromSlack: true },
        conversationOf(slackDm),
      ),
    ).toEqual({ kind: "message", text: "Thanks @Lin", authorName: "Lin", isSelf: false });
  });

  it("answers null for what only the server's list can say", () => {
    expect(entryOf([], 3)).toBeNull();
    // A newer entry the page leaves out.
    expect(entryOf([messageBody(3)], 4)).toBeNull();
    expect(
      entryOf([messageBody(3, { text: "", deletedAt: "2026-12-30T10:00:00.000Z" })], 3),
    ).toBeNull();
  });
});

describe("placeConversation", () => {
  it("keeps the notes first, then newest entry first", () => {
    const list = [notesConversation, groupConversation, bramDm, slackDm].map(conversationOf);
    const ids = (entry: Conversation) => placeConversation(list, entry).map(({ id }) => id);
    expect(ids({ ...pair, lastEntryAt: "2026-12-30T10:00:00.000Z" })).toEqual([
      notesConversation.id,
      bramDm.id,
      groupConversation.id,
      slackDm.id,
    ]);
    expect(ids(pair)).toEqual(list.map(({ id }) => id));
    expect(orderConversations(list.toReversed())).toEqual(list);
    expect(
      ids({ ...conversationOf(notesConversation), lastEntryAt: "2020-01-01T00:00:00.000Z" }),
    ).toEqual(list.map(({ id }) => id));
  });
});

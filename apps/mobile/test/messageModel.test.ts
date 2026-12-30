import { channelToken, hereToken, personToken } from "@zeke/shared/mentionTokens";
import { describe, expect, it } from "vitest";
import type { QueuedMessage } from "../src/lib/cacheDb.ts";
import {
  activeMention,
  broadcastToAsk,
  insertMention,
  mentionCandidates,
  mentionOptions,
  picksWritten,
  restoreDraftPicks,
  toSentText,
  toTypedText,
  withSlackSearch,
  writtenName,
} from "../src/lib/mentionPicker.ts";
import {
  agentLineOf,
  authorTintKeyOf,
  copiedText,
  dayLabel,
  eventText,
  knownPeople,
  mentionLook,
  mentionNamesOf,
  mergeMessages,
  messageMenu,
  messagePreviewLine,
  newerCopy,
  replierAvatars,
  stillUnsent,
  streamRows,
  threadPlaceLabel,
  threadPreviewLines,
  timeLabel,
  toggledReactions,
  typingLabel,
  unsentLabel,
  unsentMentionNames,
  isMainListMessage,
} from "../src/lib/messageModel.ts";
import { type Message, readMessage } from "../src/lib/wire.ts";
import { adaAuthor, graceAuthor, localTime, messageBody, uuidOf } from "./chatSamples.ts";
import { ada, bram } from "./fakes.ts";
import { generalChannel, grace } from "./shellSamples.ts";

const message = (sequence: number, change: Record<string, unknown> = {}): Message => {
  const read = readMessage(messageBody(sequence, change));
  if (read === undefined) {
    throw new Error("The sample message does not read.");
  }
  return read;
};

const summary = (lastReplySequence: number, replyCount = 1) => ({
  replyCount,
  lastReplyAt: localTime(10),
  lastReplySequence,
  recentRepliers: [{ userId: bram.id, name: bram.name }],
  following: true,
  lastSeenSequence: 0,
});

const queued = (clientMessageId: string, change: Partial<QueuedMessage> = {}): QueuedMessage => ({
  clientMessageId,
  workspaceId: "w",
  channelId: generalChannel.id,
  body: "Pending",
  parentMessageId: null,
  broadcastToChannel: false,
  status: "queued",
  error: null,
  createdAt: Date.parse(localTime(14)),
  attempts: 0,
  draftId: null,
  files: [],
  ...change,
});

describe("the line under a message an agent sent", () => {
  it("names the agent, and never on a deleted message or for a name that is no name", () => {
    expect(agentLineOf({ sentByAgent: "Claude Code" })).toBe("Sent by Claude Code");
    expect(agentLineOf({})).toBeUndefined();
    expect(agentLineOf({ sentByAgent: "" })).toBeUndefined();
    expect(agentLineOf({ sentByAgent: "Codex\u202e" })).toBeUndefined();
    expect(
      agentLineOf({ sentByAgent: "Codex", deletedAt: "2026-11-09T10:00:00.000Z" }),
    ).toBeUndefined();
  });
});

describe("message lists", () => {
  it("keeps the newer copy of a message, and a reply moves its parent's summary", () => {
    const first = message(1);
    const edited = message(1, { text: "Edited", change: 3 });
    const stale = message(1, { text: "Stale", change: 2 });
    expect(mergeMessages([first], [edited], () => true).map(({ text }) => text)).toEqual([
      "Edited",
    ]);
    expect(mergeMessages([edited], [stale], () => true).map(({ text }) => text)).toEqual([
      "Edited",
    ]);

    const reply = message(2, {
      reply: {
        parentMessageId: first.id,
        parentSequence: 1,
        parentExcerpt: "Message 1",
        parentExcerptCut: false,
        alsoInChannel: false,
        thread: summary(2),
      },
    });
    const merged = mergeMessages([first], [reply], isMainListMessage);
    expect(merged.map(({ id }) => id)).toEqual([first.id]);
    expect(merged[0]?.thread).toMatchObject({ replyCount: 1, lastReplySequence: 2 });
  });

  it("drops a deleted message without a thread, and keeps one with replies as a tombstone", () => {
    const held = [message(1), message(2), message(3)];
    const gone = message(2, { deletedAt: localTime(11), text: "", author: null, change: 4 });
    const tombstone = message(3, {
      deletedAt: localTime(11),
      text: "",
      author: null,
      change: 5,
      thread: summary(7, 2),
    });
    const merged = mergeMessages(held, [gone, tombstone], () => true);
    expect(merged.map(({ sequence }) => sequence)).toEqual([1, 3]);
    expect(merged[1]?.deletedAt).toBe(localTime(11));
  });

  it("keeps the summary with the later reply on a tie, and accepts a newer parent change after reply deletion", () => {
    const withThread = message(1, { thread: summary(5, 2) });
    const olderSummary = message(1, { thread: summary(4, 1) });
    expect(newerCopy(withThread, olderSummary).thread?.lastReplySequence).toBe(5);
    const editedWithoutReplies = message(1, { text: "Edited", change: 2, thread: null });
    expect(newerCopy(withThread, editedWithoutReplies).thread).toBeNull();
    const afterReplyDeleted = message(1, { text: "Edited", change: 1, thread: summary(3, 1) });
    expect(newerCopy(withThread, afterReplyDeleted)).toMatchObject({
      text: "Edited",
      thread: { replyCount: 1, lastReplySequence: 3 },
    });
  });

  it("never brings back a message whose deletion version is already recorded", () => {
    const first = message(1);
    const second = message(2);
    const deleted = message(2, { deletedAt: localTime(11), text: "", author: null, change: 4 });
    const dropped = new Map([[second.id, 4]]);
    const afterDelete = mergeMessages([first, second], [deleted], () => true, dropped);
    expect(afterDelete.map(({ sequence }) => sequence)).toEqual([1]);
    const afterDelayedPage = mergeMessages(afterDelete, [second], () => true, dropped);
    expect(afterDelayedPage.map(({ sequence }) => sequence)).toEqual([1]);
  });

  it("orders by position and leaves out what `admits` refuses", () => {
    const merged = mergeMessages([message(3)], [message(1), message(2)], (m) => m.sequence !== 2);
    expect(merged.map(({ sequence }) => sequence)).toEqual([1, 3]);
  });
});

describe("stream rows", () => {
  const options = { viewerId: ada.id, unreadAfterSequence: null, now: Date.parse(localTime(15)) };

  it("puts day separators, then groups an author's run within five minutes", () => {
    const rows = streamRows(
      [
        message(1, { createdAt: localTime(9, 0, 8) }),
        message(2, { createdAt: localTime(9, 0) }),
        message(3, { createdAt: localTime(9, 4) }),
        message(4, { createdAt: localTime(9, 10) }),
        message(5, { createdAt: localTime(9, 11), author: adaAuthor }),
        message(6, {
          createdAt: localTime(9, 12),
          author: adaAuthor,
          deletedAt: localTime(9, 13),
          thread: summary(9),
        }),
      ],
      [],
      options,
    );
    expect(
      rows.map((row) =>
        row.kind === "message"
          ? `${row.message.sequence}${row.grouped ? "+" : ""}`
          : row.kind === "day"
            ? row.label
            : row.kind,
      ),
    ).toEqual(["Yesterday", "1", "Today", "2", "3+", "4", "5", "6"]);
  });

  it("puts the unread line once, above the first message someone else wrote after the read position", () => {
    const rows = streamRows(
      [message(1), message(2, { author: adaAuthor }), message(3), message(4)],
      [],
      { ...options, unreadAfterSequence: 1 },
    );
    expect(
      rows.map((row) => (row.kind === "message" ? String(row.message.sequence) : row.kind)),
    ).toEqual(["day", "1", "2", "unread", "3", "4"]);
    const third = rows.find((row) => row.kind === "message" && row.message.sequence === 3);
    expect(third).toMatchObject({ grouped: false });
  });

  it("never puts the unread line above a doc card", () => {
    const card = { docId: uuidOf(1, 7), title: "Plan", role: "edit" as const };
    const rows = streamRows([message(1), message(2, { docShared: card }), message(3)], [], {
      ...options,
      unreadAfterSequence: 1,
    });
    expect(
      rows.map((row) => (row.kind === "message" ? String(row.message.sequence) : row.kind)),
    ).toEqual(["day", "1", "2", "unread", "3"]);
  });

  it("draws the messages not sent yet at the bottom, and drops one the server sent back", () => {
    const sent = message(1, { clientMessageId: uuidOf(1, 9) });
    const pending = [queued(uuidOf(1, 9)), queued(uuidOf(2, 9))];
    const left = stillUnsent(pending, [sent]);
    expect(left.map(({ clientMessageId }) => clientMessageId)).toEqual([uuidOf(2, 9)]);
    const rows = streamRows([sent], left, options);
    expect(rows.at(-1)).toMatchObject({ kind: "unsent", entry: { clientMessageId: uuidOf(2, 9) } });
    expect(unsentLabel(queued("a"), false)).toBe("Waiting to send");
    expect(unsentLabel(queued("a"), true)).toBe("Sending…");
    expect(unsentLabel(queued("a", { status: "sending" }), false)).toBe("Sending…");
    expect(unsentLabel(queued("a", { status: "failed" }), true)).toBe("Not sent");
    expect(unsentLabel(queued("a", { status: "discarding" }), true)).toBe("Discarding…");
  });

  it("writes days and times by hand", () => {
    const now = Date.parse(localTime(15));
    expect(dayLabel(Date.parse(localTime(9)), now)).toBe("Today");
    expect(dayLabel(Date.parse(localTime(9, 0, 8)), now)).toBe("Yesterday");
    expect(dayLabel(Date.parse(localTime(9, 0, 1)), now)).toBe("Tuesday, December 1");
    expect(dayLabel(new Date(2025, 0, 3).getTime(), now)).toBe("Friday, January 3, 2025");
    expect(timeLabel(Date.parse(localTime(9, 5)))).toBe("9:05 AM");
    expect(timeLabel(Date.parse(localTime(0, 30)))).toBe("12:30 AM");
    expect(timeLabel(Date.parse(localTime(13, 0)))).toBe("1:00 PM");
  });
});

describe("mention chips", () => {
  const known = knownPeople(
    [{ userId: bram.id, name: "Bram" }],
    [{ id: "S1", name: "Lin", external: true, company: "Globex" }],
  );

  it("shows the reader solid, others tinted, someone unknown as @unknown, and Slack people with their company", () => {
    const saved = message(1, {
      text: `${personToken(ada.id)} ${personToken(bram.id)} ${personToken("gone")} ${personToken("S1")}`,
      mentions: {
        people: [
          { userId: ada.id, name: "Ada" },
          { userId: bram.id, name: "Bram" },
          { userId: "S1", name: "Lin", slack: true },
        ],
        channel: false,
        here: false,
      },
      mentionsReader: true,
    });
    const names = mentionNamesOf(saved, ada.id, known);
    expect(mentionLook({ kind: "person", userId: ada.id }, names)).toEqual({
      label: "@Ada",
      chip: "you",
      company: null,
    });
    expect(mentionLook({ kind: "person", userId: bram.id }, names)).toEqual({
      label: "@Bram",
      chip: "other",
      company: null,
    });
    expect(mentionLook({ kind: "person", userId: "gone" }, names)).toEqual({
      label: "@unknown",
      chip: "other",
      company: null,
    });
    expect(mentionLook({ kind: "person", userId: "S1" }, names)).toEqual({
      label: "@Lin",
      chip: "slack",
      company: "Globex",
    });
    expect(copiedText(saved.text, names)).toBe("@Ada @Bram @unknown @Lin");
  });

  it("draws a broadcast solid only when it reached the reader, and as words where it does not count", () => {
    const both = message(1, {
      text: `${channelToken} ${hereToken}`,
      mentions: { people: [], channel: true, here: true },
      mentionsReader: true,
    });
    const names = mentionNamesOf(both, ada.id, known);
    expect(mentionLook({ kind: "channel" }, names).chip).toBe("you");
    // `@here` beside `@channel` may not be why the reader was mentioned.
    expect(mentionLook({ kind: "here" }, names).chip).toBe("other");
    const hereOnly = mentionNamesOf(
      message(2, {
        text: hereToken,
        mentions: { people: [], channel: false, here: true },
        mentionsReader: true,
      }),
      ada.id,
      known,
    );
    expect(mentionLook({ kind: "here" }, hereOnly).chip).toBe("you");
    const conversation = mentionNamesOf(message(3, { text: channelToken }), ada.id, known);
    expect(mentionLook({ kind: "channel" }, conversation)).toEqual({
      label: "@channel",
      chip: "plain",
      company: null,
    });
    expect(mentionLook({ kind: "channel" }, unsentMentionNames(ada.id, known, true)).chip).toBe(
      "other",
    );
    expect(mentionLook({ kind: "here" }, unsentMentionNames(ada.id, known, false)).chip).toBe(
      "plain",
    );
  });
});

describe("message helpers", () => {
  it("previews the message the long-press sheet acts on in one line", () => {
    expect(messagePreviewLine(message(1), "Ship it\n\n  today ")).toBe("Ship it today");
    expect(messagePreviewLine(message(2, { deletedAt: localTime(11), text: "" }), "")).toBe(
      "This message was deleted.",
    );
    expect(
      messagePreviewLine(
        message(3, {
          text: "",
          docShared: { docId: uuidOf(1, 7), title: "Plan", role: "edit" },
        }),
        "",
      ),
    ).toBe("Shared a doc: Plan");
    expect(messagePreviewLine({ deletedAt: null, files: [{}] }, "")).toBe("1 file");
    expect(messagePreviewLine({ deletedAt: null, files: [{}], slackFiles: [{}, {}] }, "  ")).toBe(
      "3 files",
    );
    expect(messagePreviewLine({ deletedAt: null }, "")).toBe("No text");
  });

  it("adds and takes back the reader's reaction as the server would", () => {
    expect(toggledReactions([], "👍", true)).toEqual([
      { emoji: "👍", count: 1, reacted: true, people: [] },
    ]);
    const others = [{ emoji: "👍", count: 2, reacted: false, people: [] }];
    expect(toggledReactions(others, "👍", true)).toEqual([
      { emoji: "👍", count: 3, reacted: true, people: [] },
    ]);
    expect(
      toggledReactions([{ emoji: "👍", count: 1, reacted: true, people: [] }], "👍", false),
    ).toEqual([]);
    expect(toggledReactions(others, "👍", false)).toBe(others);
  });

  it("writes history lines, typing and thread previews in words", () => {
    expect(
      eventText(
        {
          _tag: "PeopleAdded",
          people: [
            { userId: bram.id, name: "Bram" },
            { userId: grace.id, name: "Grace" },
          ],
          sharedHistory: true,
        },
        "Ada",
      ),
    ).toBe("Ada added Bram and Grace");
    expect(
      eventText({ _tag: "SlackLinked", slackChannelName: "design", automatic: true }, ""),
    ).toBe("Linked to Slack #design automatically");
    expect(typingLabel([])).toBeNull();
    expect(typingLabel(["Bram"])).toBe("Bram is typing…");
    expect(typingLabel(["Bram", "Grace"])).toBe("Bram and Grace are typing…");
    expect(typingLabel(["Bram", "Grace", "Lin"])).toBe("Several people are typing…");
  });

  it("names a followed thread's place and lines", () => {
    const item = {
      channelId: generalChannel.id,
      channelKind: "conversation" as const,
      channelName: null,
      channelVisibility: "private" as const,
      people: [
        { userId: ada.id, name: "Ada", image: null, isInWorkspace: true },
        { userId: bram.id, name: "Bram", image: null, isInWorkspace: true },
      ],
      slackPeople: [],
      parentMessageId: uuidOf(1),
      parentSequence: 1,
      parentAuthor: adaAuthor,
      parentSlackAuthor: null,
      parentExcerpt: `Hi ${personToken(bram.id)}`,
      parentExcerptCut: true,
      parentCreatedAt: localTime(9),
      parentFileCount: 0,
      replyCount: 1,
      lastReplyAt: localTime(10),
      lastReplySequence: 2,
      lastSeenSequence: 0,
      recentRepliers: [],
      latestReply: {
        messageId: uuidOf(2),
        sequence: 2,
        author: graceAuthor,
        slackAuthor: null,
        excerpt: "",
        excerptCut: false,
        createdAt: localTime(10),
        fileCount: 1,
      },
      following: true,
      hasNew: true,
    };
    expect(threadPlaceLabel(item, ada.id)).toBe("Bram");
    expect(
      threadPlaceLabel({ ...item, channelKind: "channel", channelName: "general" }, ada.id),
    ).toBe("#general");
    expect(threadPreviewLines(item, (id) => (id === bram.id ? "Bram" : undefined))).toEqual({
      parentAuthor: "Ada",
      parent: "Hi @Bram…",
      latest: "Grace: Shared a file",
    });
  });

  it("offers each action only where the person may take it", () => {
    const context = {
      viewerId: ada.id,
      role: "member" as const,
      isChannel: true,
      isMember: true,
      canPost: true,
      inMainList: true,
    };
    const mine = message(1, { author: adaAuthor });
    expect(messageMenu(mine, context)).toEqual({
      react: true,
      reply: true,
      copy: true,
      edit: true,
      delete: "own",
      markUnread: true,
    });
    const theirs = message(2);
    expect(messageMenu(theirs, context)).toMatchObject({ edit: false, delete: null });
    expect(messageMenu(theirs, { ...context, role: "admin" })).toMatchObject({
      delete: "moderator",
    });
    expect(messageMenu(theirs, { ...context, role: "admin", isChannel: false })).toMatchObject({
      delete: null,
    });
    expect(messageMenu(theirs, { ...context, inMainList: false })).toMatchObject({
      reply: false,
      markUnread: false,
    });
    expect(messageMenu(theirs, { ...context, isMember: false, canPost: false })).toMatchObject({
      react: false,
      markUnread: false,
    });
    const tombstone = message(3, {
      deletedAt: localTime(11),
      text: "",
      author: null,
      thread: summary(5),
    });
    expect(messageMenu(tombstone, context)).toEqual({
      react: false,
      reply: true,
      copy: false,
      edit: false,
      delete: null,
      markUnread: false,
    });
  });

  it("offers nothing on a doc card: nobody edits, deletes, reacts to or replies to one", () => {
    const card = message(4, {
      author: adaAuthor,
      text: "Shared a doc: Plan",
      docShared: { docId: uuidOf(1, 7), title: "Plan", role: "edit" },
    });
    const none = {
      react: false,
      reply: false,
      copy: false,
      edit: false,
      delete: null,
      markUnread: false,
    };
    const context = {
      viewerId: ada.id,
      role: "owner" as const,
      isChannel: true,
      isMember: true,
      canPost: true,
      inMainList: true,
    };
    expect(messageMenu(card, context)).toEqual(none);
    expect(messageMenu({ ...card, author: null }, context)).toEqual(none);
  });
});

describe("mention picker", () => {
  const members = [
    { userId: bram.id, name: "Bram" },
    { userId: grace.id, name: "Grace Hopper" },
    { userId: ada.id, name: "Ada" },
    { userId: "zoe01", name: "Zoë" },
  ];
  const slackPeople = [
    { id: "S1", name: "Lin", external: true, company: "Globex", inChannel: true },
    { id: "S2", name: "Kai", external: false, company: null, inChannel: false },
    {
      id: "S3",
      name: "Gone",
      external: false,
      company: null,
      inChannel: true,
      inactive: true as const,
    },
  ];

  it("finds the @query being typed, and only there", () => {
    expect(activeMention("Hi @br", 6)).toEqual({ start: 3, end: 6, query: "br" });
    expect(activeMention("@", 1)).toEqual({ start: 0, end: 1, query: "" });
    expect(activeMention("(@gr", 4)).toEqual({ start: 1, end: 4, query: "gr" });
    expect(activeMention("@Grace Ho", 9)?.query).toBe("Grace Ho");
    expect(activeMention("ada@acme", 8)).toBeUndefined();
    expect(activeMention("\\@br", 4)).toBeUndefined();
    expect(activeMention("@ br", 4)).toBeUndefined();
    expect(activeMention("@br\nx", 5)).toBeUndefined();
  });

  it("offers the channel's people first, then everyone else, never the reader or an inactive Slack account", () => {
    const candidates = mentionCandidates({
      readerId: ada.id,
      isGuest: false,
      workspaceMembers: members,
      channelPeople: [{ userId: grace.id, name: "Grace Hopper" }],
      slackPeople,
    });
    expect(
      candidates.map(({ name, inChannel }) => `${name}${inChannel ? "" : " (not in channel)"}`),
    ).toEqual([
      "Grace Hopper",
      "Lin",
      "Bram (not in channel)",
      "Kai (not in channel)",
      "Zoë (not in channel)",
    ]);
    expect(candidates.find(({ userId }) => userId === "S1")).toMatchObject({
      slack: true,
      company: "Globex",
    });
    const guest = mentionCandidates({
      readerId: ada.id,
      isGuest: true,
      workspaceMembers: members,
      channelPeople: [{ userId: grace.id, name: "Grace Hopper" }],
      slackPeople,
    });
    expect(guest.map(({ name }) => name)).toEqual(["Grace Hopper", "Lin"]);
    expect(
      withSlackSearch(slackPeople, [slackPeople[0]!, { ...slackPeople[1]!, id: "S9" }]).map(
        ({ id }) => id,
      ),
    ).toEqual(["S1", "S2", "S3", "S9"]);
  });

  it("lists broadcasts in a channel, warns in a large one, and matches names by word without accents", () => {
    const candidates = mentionCandidates({
      readerId: ada.id,
      isGuest: false,
      workspaceMembers: members,
      channelPeople: undefined,
      slackPeople: [],
    });
    const small = mentionOptions({ query: "", candidates, inChannel: true, peopleInChannel: 5 });
    expect(small.slice(0, 2)).toEqual([
      { kind: "broadcast", broadcast: "channel", warn: false },
      { kind: "broadcast", broadcast: "here", warn: false },
    ]);
    const large = mentionOptions({ query: "he", candidates, inChannel: true, peopleInChannel: 6 });
    expect(large).toEqual([{ kind: "broadcast", broadcast: "here", warn: true }]);
    const words = (query: string) =>
      mentionOptions({ query, candidates, inChannel: false, peopleInChannel: 2 }).map((option) =>
        option.kind === "person" ? option.candidate.name : option.broadcast,
      );
    expect(words("ho")).toEqual(["Grace Hopper"]);
    expect(words("zoe")).toEqual(["Zoë"]);
    expect(words("ch")).toEqual([]);
  });

  it("writes a picked name into the box, and sends it as the person's token", () => {
    const active = activeMention("Hi @gr", 6);
    if (active === undefined) {
      throw new Error("No @query.");
    }
    const picked = insertMention("Hi @gr", active, {
      kind: "person",
      candidate: {
        userId: grace.id,
        name: "Grace Hopper",
        inChannel: true,
        slack: false,
        company: null,
      },
    });
    expect(picked).toEqual({
      text: "Hi @Grace Hopper ",
      caret: 17,
      picked: { userId: grace.id, name: "Grace Hopper" },
    });
    const sent = toSentText(
      `${picked.text}and @Grace`,
      [{ userId: grace.id, name: "Grace Hopper" }],
      true,
    );
    expect(sent).toBe(`Hi ${personToken(grace.id)} and @Grace`);
    const broadcast = insertMention(
      "@ch",
      { start: 0, end: 3, query: "ch" },
      { kind: "broadcast", broadcast: "channel", warn: true },
    );
    expect(broadcast.text).toBe("@channel ");
  });

  it("makes tokens only where a mention counts", () => {
    const bramPick = [{ userId: bram.id, name: "Bram" }];
    expect(toSentText("`@Bram` and @Bram", bramPick, false)).toBe(
      `\`@Bram\` and ${personToken(bram.id)}`,
    );
    expect(toSentText("\\@Bram mail bram@Bram.example @Bramble", bramPick, false)).toBe(
      "\\@Bram mail bram@Bram.example @Bramble",
    );
    expect(toSentText("_@Bram_", bramPick, false)).toBe(`_${personToken(bram.id)}_`);
    expect(toSentText("@channel and @here", [], true)).toBe(`${channelToken} and ${hereToken}`);
    expect(toSentText("@channel and @here", [], false)).toBe("@channel and @here");
    expect(toSentText("```\n@channel\n```", [], true)).toBe("```\n@channel\n```");
  });

  it("tells names apart: the longest first, and two people of one name by order", () => {
    const people = [
      { userId: "ada1", name: "Ada" },
      { userId: "ada2", name: "Ada Lovelace" },
    ];
    expect(toSentText("@Ada Lovelace and @Ada", people, false)).toBe(
      `${personToken("ada2")} and ${personToken("ada1")}`,
    );
    const twoSams = [
      { userId: "sam1", name: "Sam" },
      { userId: "sam2", name: "Sam" },
    ];
    expect(toSentText("@Sam @Sam @Sam", twoSams, false)).toBe(
      `${personToken("sam1")} ${personToken("sam2")} ${personToken("sam2")}`,
    );
  });

  it("escapes a name that holds token characters, so it can never make a token of its own", () => {
    const odd = { userId: "odd1", name: "<!channel> @here" };
    expect(writtenName(odd.name)).toBe("\\<!channel> \\@here");
    const typed = `Hi @${writtenName(odd.name)}`;
    expect(toSentText(typed, [odd], true)).toBe(`Hi ${personToken("odd1")}`);
    expect(toSentText(typed, [], true)).toBe(typed);
  });

  it("reads a saved message back into the box and sends the same text again", () => {
    const text = `Hey ${personToken(bram.id)}, ${channelToken} \`${personToken(bram.id)}\` ${personToken("gone")}`;
    const names = mentionNamesOf(
      message(1, {
        text,
        mentions: { people: [{ userId: bram.id, name: "Bram" }], channel: true, here: false },
      }),
      ada.id,
      new Map(),
    );
    const typed = toTypedText(text, names, true);
    expect(typed).toEqual({
      text: `Hey @Bram, @channel \`${personToken(bram.id)}\` ${personToken("gone")}`,
      picked: [{ userId: bram.id, name: "Bram" }],
    });
    expect(toSentText(typed.text, typed.picked, true)).toBe(text);
    expect(toTypedText(channelToken, names, false).text).toBe(channelToken);
  });

  it("asks before a broadcast in a large channel, never for a plain reply or one already saved", () => {
    expect(
      broadcastToAsk({ sentText: channelToken, peopleInChannel: 6, isPlainReply: false }),
    ).toBe("channel");
    expect(broadcastToAsk({ sentText: hereToken, peopleInChannel: 6, isPlainReply: false })).toBe(
      "here",
    );
    expect(
      broadcastToAsk({ sentText: channelToken, peopleInChannel: 5, isPlainReply: false }),
    ).toBeUndefined();
    expect(
      broadcastToAsk({ sentText: channelToken, peopleInChannel: 9, isPlainReply: true }),
    ).toBeUndefined();
    expect(
      broadcastToAsk({ sentText: `\`${channelToken}\``, peopleInChannel: 9, isPlainReply: false }),
    ).toBeUndefined();
    expect(
      broadcastToAsk({
        sentText: hereToken,
        peopleInChannel: 9,
        isPlainReply: false,
        savedText: channelToken,
      }),
    ).toBeUndefined();
    expect(
      broadcastToAsk({
        sentText: channelToken,
        peopleInChannel: 9,
        isPlainReply: false,
        savedText: hereToken,
      }),
    ).toBe("channel");
  });

  it("reads back the picks a draft still writes, and resolves restored draft mentions once people load", () => {
    expect(
      picksWritten("Hi @Bram and @Bram", [
        { userId: bram.id, name: "Bram" },
        { userId: grace.id, name: "Grace" },
      ]),
    ).toEqual([{ userId: bram.id, name: "Bram" }]);

    // Draft restored before Slack people loaded: resolves @Lin when Lin arrives, without picking hand-typed @Grace.
    const restored = restoreDraftPicks(
      "Hey @Lin, check this",
      "Hey @Lin, check this @Grace",
      [],
      [
        { userId: "S1", name: "Lin" },
        { userId: grace.id, name: "Grace" },
      ],
    );
    expect(restored).toEqual([{ userId: "S1", name: "Lin" }]);
    expect(toSentText("Hey @Lin, check this @Grace", restored, true)).toBe(
      `Hey ${personToken("S1")}, check this @Grace`,
    );
  });
});

describe("avatar tints", () => {
  it("tints a member by user id, a Slack person by Slack id, and no app or deleted author", () => {
    expect(authorTintKeyOf(message(1, { author: adaAuthor }))).toBe(ada.id);
    const slackAuthor = { slackPersonId: "U9", name: "Lin", company: null, hasPicture: false };
    expect(
      authorTintKeyOf(
        message(1, { author: null, slackAuthor: { ...slackAuthor, kind: "person" } }),
      ),
    ).toBe("U9");
    expect(
      authorTintKeyOf(message(1, { author: null, slackAuthor: { ...slackAuthor, kind: "app" } })),
    ).toBeNull();
    expect(authorTintKeyOf(message(1, { author: null, slackAuthor: null }))).toBeNull();
  });

  it("draws repliers as Zeke Desktop does", () => {
    expect(
      replierAvatars([
        { userId: bram.id, name: bram.name },
        { userId: "slack:U9", name: null },
        { userId: "gone", name: null },
      ]),
    ).toEqual([
      { name: bram.name, tintKey: bram.id },
      { name: "Slack", tintKey: "U9" },
      { name: "?", tintKey: null },
    ]);
  });
});

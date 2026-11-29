import type { ChannelsViewEncoded } from "@zeke/shared";
import { threadExcerptLength } from "@zeke/shared/messageText";
import { describe, expect, it, vi } from "vitest";
import { alsoSendLabel, messageBoxLabel } from "../src/renderer/lib/conversations.ts";
import { shortWhen } from "../src/renderer/lib/messageGroups.ts";
import {
  repliersKeyOf,
  repliersOf,
  repliesCount,
  threadExcerpt,
  threadLineName,
  threadLineWords,
  threadTypers,
  withExcerpt,
} from "../src/renderer/lib/threads.ts";

vi.stubEnv("TZ", "UTC");
const now = new Date("2026-11-25T12:00:00.000Z");

type ChannelEntry = NonNullable<ChannelsViewEncoded["workspace"]>["channels"][number];

const channel = (conversation: ChannelEntry["conversation"]): ChannelEntry => ({
  id: "c-1",
  name: conversation === null ? "design" : "",
  visibility: "public",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: 2,
  conversation,
});

const person = (userId: string, name: string) => ({
  userId,
  name,
  isYou: userId === "ada",
  isInWorkspace: true,
});

const excerpt = (parentExcerpt: string, parentExcerptCut = false) =>
  threadExcerpt({ parentExcerpt, parentExcerptCut });

describe("the start of the message a reply answers", () => {
  it("collapses whitespace and keeps every character as typed", () => {
    expect(excerpt("  **Ship**\n\n  <b>it</b>\t? ")).toBe("**Ship** <b>it</b> ?");
    expect(withExcerpt("replied to a thread", excerpt("Ship it?"))).toBe(
      "replied to a thread: Ship it?",
    );
    expect(withExcerpt("replied to a thread", excerpt("  "))).toBe("replied to a thread");
  });

  it("ends with … only when the parent's text was cut, whatever the excerpt's length", () => {
    const full = "x".repeat(threadExcerptLength);
    // A parent of exactly the excerpt's length is whole.
    expect(excerpt(full)).toBe(full);
    expect(excerpt(full, true)).toBe(`${full}…`);
    expect(excerpt("short", true)).toBe("short…");
    expect(excerpt("  ", true)).toBe("");
  });
});

describe("the line under a message with replies", () => {
  it("counts replies and says when the last came", () => {
    expect(repliesCount(1)).toBe("1 reply");
    expect(repliesCount(2)).toBe("2 replies");
    expect(
      threadLineWords(
        {
          replyCount: 1,
          lastReplyAt: "2026-11-25T11:14:00.000Z",
          hasNew: false,
          waiting: 0,
          notSent: 0,
        },
        now,
      ),
    ).toEqual({
      replies: "1 reply",
      newMark: null,
      lastReply: "Last reply 11:14",
      waiting: null,
      notSent: null,
    });
    expect(
      threadLineWords(
        { replyCount: 0, lastReplyAt: null, hasNew: true, waiting: 2, notSent: 1 },
        now,
      ),
    ).toEqual({
      replies: null,
      // No "New" without a saved reply.
      newMark: null,
      lastReply: null,
      waiting: "2 replies waiting to send",
      notSent: "1 reply not sent",
    });
    expect(
      threadLineWords(
        { replyCount: 0, lastReplyAt: null, hasNew: false, waiting: 0, notSent: 0 },
        now,
      ),
    ).toBeNull();
  });

  it("says New after the count, and new replies in its name, not View thread", () => {
    const words = threadLineWords(
      {
        replyCount: 3,
        lastReplyAt: "2026-11-25T11:14:00.000Z",
        hasNew: true,
        waiting: 0,
        notSent: 1,
      },
      now,
    );
    expect(words?.newMark).toBe("New");
    expect(words === null ? null : threadLineName(words)).toBe(
      "3 replies · new replies · Last reply 11:14 · 1 reply not sent",
    );
  });

  it("carries the repliers as one string and reads them back, a deleted account included", () => {
    const repliers = [
      { userId: "grace", name: "Grace" },
      { userId: "gone", name: null },
    ];
    expect(repliersOf(repliersKeyOf(repliers))).toEqual(repliers);
  });

  it("says the day of a time on another day", () => {
    expect(shortWhen("2026-11-25T00:05:00.000Z", now)).toBe("0:05");
    expect(shortWhen("2026-11-24T23:55:00.000Z", now)).toBe("yesterday at 23:55");
    expect(shortWhen("2026-11-02T10:00:00.000Z", now)).toBe("2 Nov");
    expect(shortWhen("2025-12-31T10:00:00.000Z", now)).toBe("31 Dec 2025");
  });
});

describe("words about the place of a thread", () => {
  it("names the place the checkbox also sends to", () => {
    expect(alsoSendLabel(channel(null))).toBe("Also send to #design");
    const notes = { people: [person("ada", "Ada")], isNotes: true, lastEntryAt: null };
    expect(alsoSendLabel(channel(notes))).toBe("Also send to your notes");
    const pair = {
      people: [person("ada", "Ada"), person("grace", "Grace")],
      isNotes: false,
      lastEntryAt: null,
    };
    expect(alsoSendLabel(channel(pair))).toBe("Also send to direct message");
    expect(messageBoxLabel(channel(notes), "ada")).toBe("Write a note");
    expect(messageBoxLabel(channel(null), "ada")).toBe("Message #design");
  });

  it("finds who types in one thread, and nobody for another", () => {
    const typing = {
      channelId: "c-1",
      userIds: ["alan"],
      threads: [{ parentMessageId: "m-1", userIds: ["grace", "linus"] }],
    };
    expect(threadTypers(typing, "m-1")).toEqual(["grace", "linus"]);
    expect(threadTypers(typing, "m-2")).toEqual([]);
  });
});

import type { MessageViewEncoded } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import {
  dayLabel,
  formatTime,
  layoutMessages,
  shortDay,
} from "../src/renderer/lib/messageGroups.ts";

// A time zone eight hours behind UTC in November, so a day in UTC and a
// day here differ. Node reads TZ again whenever it is set.
process.env.TZ = "America/Los_Angeles";

/** Wednesday 25 November 2026, noon in Los Angeles. */
const now = new Date("2026-11-25T20:00:00.000Z");

const ada = { userId: "u-ada", name: "Ada Lovelace" };
const grace = { userId: "u-grace", name: "Grace Hopper" };

let sequence = 0;
const message = (
  sentAt: string,
  author: MessageViewEncoded["author"] = ada,
): MessageViewEncoded => {
  sequence += 1;
  return {
    id: `m-${sequence}`,
    sequence,
    position: sequence,
    author,
    isOwn: false,
    text: `Message ${sequence}`,
    sentAt,
    event: null,
    thread: null,
    reply: null,
    mentions: null,
    mentionsReader: false,
    editedAt: null,
    change: 0,
    canEdit: false,
    deleted: false,
    reactions: [],
  };
};

/** What `layoutMessages` says about each message, as [starts a group, day label]. */
const shape = (messages: MessageViewEncoded[]) =>
  layoutMessages(messages, { now }).map((row) => [row.startsGroup, row.dayLabel]);

describe("dayLabel", () => {
  it("says Today and Yesterday by this computer's days, not UTC's", () => {
    // 23:30 on Tuesday in Los Angeles, already Wednesday in UTC.
    expect(dayLabel(new Date("2026-11-25T07:30:00.000Z"), now)).toBe("Yesterday");
    // 00:30 on Wednesday in Los Angeles.
    expect(dayLabel(new Date("2026-11-25T08:30:00.000Z"), now)).toBe("Today");
  });

  it("writes an older day in the window's English, with the year only when it is not this year", () => {
    expect(dayLabel(new Date("2026-11-23T20:00:00.000Z"), now)).toBe("Monday 23 November");
    expect(dayLabel(new Date("2025-11-23T20:00:00.000Z"), now)).toBe("Sunday, 23 November 2025");
  });

  it("knows yesterday across the start of a month and a year", () => {
    const newYear = new Date("2027-01-01T20:00:00.000Z");
    expect(dayLabel(new Date("2026-12-31T20:00:00.000Z"), newYear)).toBe("Yesterday");
  });
});

describe("formatTime", () => {
  it("writes hours and minutes in this computer's time zone, in the window's English", () => {
    expect(formatTime("2026-11-25T17:41:00.000Z")).toBe("9:41");
    expect(formatTime("2026-11-26T01:05:00.000Z")).toBe("17:05");
  });
});

describe("layoutMessages", () => {
  it("groups one person's messages until more than five minutes pass", () => {
    expect(
      shape([
        message("2026-11-25T17:00:00.000Z"),
        message("2026-11-25T17:04:00.000Z"),
        // Exactly five minutes after the one before: still the same group.
        message("2026-11-25T17:09:00.000Z"),
        // Five minutes and a second: a new group.
        message("2026-11-25T17:14:01.000Z"),
      ]),
    ).toEqual([
      [true, "Today"],
      [false, null],
      [false, null],
      [true, null],
    ]);
  });

  it("starts a group for a message of files alone after one with files, so they never read as one", () => {
    const file = {
      id: "f-1",
      name: "site.jpg",
      size: 1000,
      kind: "jpeg" as const,
      width: 1200,
      height: 800,
      hasPreview: true,
    };
    const withFiles = (sentAt: string, text: string) => ({
      ...message(sentAt),
      text,
      files: [{ ...file, id: `f-${sequence}` }],
    });
    expect(
      shape([
        withFiles("2026-11-25T17:00:00.000Z", "The site, this morning"),
        // Files alone, under files: a group of its own.
        withFiles("2026-11-25T17:01:00.000Z", ""),
        // Text with files, under files: still grouped, its text sets it apart.
        withFiles("2026-11-25T17:02:00.000Z", "And the gate"),
        // Text alone, under files: grouped.
        message("2026-11-25T17:03:00.000Z"),
        // Files alone, under text: grouped.
        withFiles("2026-11-25T17:04:00.000Z", ""),
      ]),
    ).toEqual([
      [true, "Today"],
      [true, null],
      [false, null],
      [false, null],
      [false, null],
    ]);
  });

  it("writes the day in each group's time, with no day lines, when asked", () => {
    const rows = layoutMessages(
      [
        message("2026-11-23T10:00:00.000Z"),
        message("2026-11-24T17:00:00.000Z"),
        message("2026-11-25T17:00:00.000Z"),
        message("2026-11-25T17:01:00.000Z"),
      ],
      { now, days: "in-times" },
    );
    expect(rows.map((row) => [row.startsGroup, row.dayLabel, row.when])).toEqual([
      [true, null, "23 Nov at 2:00"],
      [true, null, "Yesterday at 9:00"],
      [true, null, "Today at 9:00"],
      [false, null, "Today at 9:01"],
    ]);
    // The channel's list keeps the time alone beside the name.
    expect(layoutMessages([message("2026-11-24T17:00:00.000Z")], { now })[0]?.when).toBe("9:00");
  });

  it("starts a group when the author changes, and never groups deleted accounts", () => {
    expect(
      shape([
        message("2026-11-25T17:00:00.000Z", ada),
        message("2026-11-25T17:01:00.000Z", grace),
        message("2026-11-25T17:02:00.000Z", null),
        message("2026-11-25T17:03:00.000Z", null),
        message("2026-11-25T17:04:00.000Z", grace),
      ]),
    ).toEqual([
      [true, "Today"],
      [true, null],
      [true, null],
      [true, null],
      [true, null],
    ]);
  });

  it("puts a day above the first message of each local day, which starts a group", () => {
    expect(
      shape([
        message("2026-11-23T20:00:00.000Z"),
        // 23:58 and 00:01 in Los Angeles: three minutes apart, two days.
        message("2026-11-25T07:58:00.000Z"),
        message("2026-11-25T08:01:00.000Z"),
        message("2026-11-25T08:02:00.000Z"),
      ]),
    ).toEqual([
      [true, "Monday 23 November"],
      [true, "Yesterday"],
      [true, "Today"],
      [false, null],
    ]);
  });

  it("breaks a group at a history line, which the messages after it do not join", () => {
    const line: MessageViewEncoded = {
      ...message("2026-11-25T17:01:00.000Z", ada),
      text: "",
      event: { people: [grace], sharedHistory: true },
    };
    expect(
      shape([
        message("2026-11-25T17:00:00.000Z", ada),
        line,
        message("2026-11-25T17:02:00.000Z", ada),
        message("2026-11-25T17:03:00.000Z", ada),
      ]),
    ).toEqual([
      [true, "Today"],
      [true, null],
      [true, null],
      [false, null],
    ]);
  });

  it("lays out nothing for no messages", () => {
    expect(layoutMessages([], { now })).toEqual([]);
  });
});

describe("the NEW line", () => {
  it("goes on the first message past the read position that someone else wrote, and starts a group", () => {
    const first = message("2026-11-25T17:00:00.000Z", grace);
    const own = { ...message("2026-11-25T17:01:00.000Z", ada), isOwn: true };
    const line = {
      ...message("2026-11-25T17:01:30.000Z", grace),
      text: "",
      event: { _tag: "PeopleAdded" as const, people: [], sharedHistory: false },
    };
    const unread = message("2026-11-25T17:02:00.000Z", grace);
    const next = message("2026-11-25T17:03:00.000Z", grace);
    const rows = layoutMessages([first, own, line, unread, next], {
      now,
      newAfterSequence: first.sequence,
    });
    expect(rows.map((row) => row.startsNew)).toEqual([false, false, false, true, false]);
    // Grace's message right after her history line starts a group anyway;
    // the next one, a minute later, does not.
    expect(rows.map((row) => row.startsGroup)).toEqual([true, true, true, true, false]);
  });

  it("never goes on a message the Slack history copy wrote: history is never unread", () => {
    const first = message("2026-11-25T17:00:00.000Z", grace);
    // Every copied row carries `copiedFromSlack`; one in the band `slackHistory` too.
    const banded = {
      ...message("2026-11-25T17:01:00.000Z", grace),
      slackHistory: true as const,
      copiedFromSlack: true as const,
    };
    const above = {
      ...message("2026-11-25T17:02:00.000Z", grace),
      copiedFromSlack: true as const,
    };
    const unread = message("2026-11-25T17:03:00.000Z", grace);
    const rows = layoutMessages([first, banded, above, unread], {
      now,
      newAfterSequence: first.sequence,
    });
    expect(rows.map((row) => row.startsNew)).toEqual([false, false, false, true]);
  });

  it("never goes on a doc card, so it stays above the first unread written message", () => {
    const first = message("2026-11-25T17:00:00.000Z", grace);
    const card: MessageViewEncoded = {
      ...message("2026-11-25T17:01:00.000Z", grace),
      text: "Shared a doc: Board update",
      docShared: { docId: "d-board", title: "Board update", role: "edit" },
    };
    const unread = message("2026-11-25T17:02:00.000Z", grace);
    const rows = layoutMessages([first, card, unread], {
      now,
      newAfterSequence: first.sequence,
    });
    expect(rows.map((row) => row.startsNew)).toEqual([false, false, true]);
  });

  it("starts a group even inside one, and is drawn nowhere without a position", () => {
    const first = message("2026-11-25T17:00:00.000Z", grace);
    const second = message("2026-11-25T17:01:00.000Z", grace);
    expect(
      layoutMessages([first, second], { now, newAfterSequence: first.sequence }).map((row) => [
        row.startsGroup,
        row.startsNew,
      ]),
    ).toEqual([
      [true, false],
      [true, true],
    ]);
    expect(layoutMessages([first, second], { now }).some((row) => row.startsNew)).toBe(false);
  });

  it("never sits above a deleted message, which stands apart as another author would", () => {
    const first = message("2026-11-25T17:00:00.000Z", grace);
    const deleted = {
      ...message("2026-11-25T17:01:00.000Z", null),
      text: "",
      deleted: true,
      thread: {
        replyCount: 2,
        lastReplyAt: "2026-11-25T17:05:00.000Z",
        lastReplySequence: 9,
        recentRepliers: [],
        following: false,
        lastSeenSequence: 0,
        hasNew: false,
      },
    };
    const next = message("2026-11-25T17:02:00.000Z", grace);
    const rows = layoutMessages([first, deleted, next], { now, newAfterSequence: first.sequence });
    expect(rows.map((row) => row.startsNew)).toEqual([false, false, true]);
    expect(rows.map((row) => row.startsGroup)).toEqual([true, true, true]);
  });
});

const saturday = new Date(2026, 11, 26, 12, 0);

/** The last minute of a day here. */
const lateOn = (year: number, month: number, day: number) =>
  new Date(year, month - 1, day, 23, 59).toISOString();

describe("shortDay", () => {
  it("says the time today, then yesterday, the weekday, and the day", () => {
    const early = new Date(2026, 11, 26, 0, 1).toISOString();
    expect(shortDay(early, saturday)).toBe(formatTime(early));
    expect(shortDay(lateOn(2026, 12, 25), saturday)).toBe("yesterday");
    expect(shortDay(lateOn(2026, 12, 21), saturday)).toBe("Monday");
    expect(shortDay(lateOn(2026, 12, 20), saturday)).toBe("Sunday");
    // A week ago has the same weekday as today: its date tells them apart.
    expect(shortDay(lateOn(2026, 12, 19), saturday)).toBe("19 Dec");
    expect(shortDay(lateOn(2025, 12, 12), saturday)).toBe("12 Dec 2025");
  });
});

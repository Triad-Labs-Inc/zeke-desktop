import type { Message, ThreadSummary } from "@zeke/shared";
import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import { asPosition, type PlacedMessage, repliesInSpan } from "../src/main/cache/messageRuns.ts";
import {
  mergeByPosition,
  mergeSummaries,
  newerMessage,
  summariesIn,
  toMessageView,
  withChangedMessages,
  withNewerSummaries,
  withSummariesKeptFrom,
  withThreadSeen,
} from "../src/main/messages/messageViews.ts";

/** Threads' summaries on the messages as the window gets them (`messageViews.ts`). */

const uuid = (sequence: number) => `30000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
const at = (sequence: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 27) + sequence * 1000);

const summary = (count: number, last: number): ThreadSummary => ({
  replyCount: count,
  lastReplyAt: at(last),
  lastReplySequence: last,
  recentRepliers: [],
  following: false,
  lastSeenSequence: 0,
});

const message = (sequence: number, thread: ThreadSummary | null = null): PlacedMessage => ({
  _tag: "Message",
  id: uuid(sequence),
  channelId: "20000000-0000-4000-8000-000000000001",
  sequence,
  position: sequence,
  clientMessageId: uuid(sequence + 100_000),
  author: { _tag: "Person", userId: "grace", name: "Grace", image: null },
  text: `Message ${sequence}`,
  createdAt: at(sequence),
  event: null,
  thread,
  reply: null,
  mentions: null,
  mentionsReader: false,
});

const reply = (sequence: number, parent: number, thread: ThreadSummary): PlacedMessage => ({
  ...message(sequence),
  reply: {
    parentMessageId: uuid(parent),
    parentSequence: parent,
    parentExcerpt: `Message ${parent}`,
    parentExcerptCut: false,
    alsoInChannel: false,
    thread,
  },
});

/** No message known deleted. */
const none = new Map<number, string>();

const views = (messages: ReadonlyArray<Message>) =>
  messages.map((entry) => toMessageView(entry, "ada"));

const countsOf = (list: ReadonlyArray<{ readonly thread: { replyCount: number } | null }>) =>
  list.map((entry) => entry.thread?.replyCount ?? 0);

describe("withNewerSummaries", () => {
  // Every other message, so the list has gaps, as a main list does.
  const list = views(Array.from({ length: 200 }, (_, index) => message(index * 2 + 1)));

  it("finds each parent by its sequence and copies only when a summary is newer", () => {
    const told = summariesIn(
      [reply(500, 7, summary(2, 500)), reply(501, 399, summary(1, 501))],
      "ada",
    );
    const next = withNewerSummaries(list, told, "ada");
    expect(next).not.toBe(list);
    expect(next[3]?.thread?.replyCount).toBe(2);
    expect(next[199]?.thread?.replyCount).toBe(1);
    // Every other message is the very same object.
    expect(next.filter((entry, index) => entry === list[index])).toHaveLength(198);
    // An older summary, or one of a parent not loaded, changes nothing.
    expect(
      withNewerSummaries(next, summariesIn([reply(400, 7, summary(1, 400))], "ada"), "ada"),
    ).toBe(next);
    expect(
      withNewerSummaries(next, summariesIn([reply(600, 8, summary(1, 600))], "ada"), "ada"),
    ).toBe(next);
  });

  it("takes no summary for a message whose sequence matches but whose id does not", () => {
    const told = new Map(
      [...summariesIn([reply(500, 7, summary(2, 500))], "ada")].map(([, summaryTold]) => [
        "other",
        summaryTold,
      ]),
    );
    expect(withNewerSummaries(list, told, "ada")).toBe(list);
  });
});

describe("withSummariesKeptFrom", () => {
  it("keeps a newer summary the replaced list held, by sequence, and the page's when newer", () => {
    const known = views([message(1), message(2, summary(3, 9)), message(4, summary(1, 5))]);
    const incoming = views([message(2, summary(2, 8)), message(4, summary(2, 6)), message(10)]);
    expect(countsOf(withSummariesKeptFrom(incoming, known, "ada", none))).toEqual([3, 2, 0]);
    const same = views([message(4, summary(1, 5)), message(10)]);
    expect(withSummariesKeptFrom(same, known, "ada", none)).toBe(same);
  });
});

/** Ada's question, at reply `last`, Grace's reply newest, seen up to `seen`. */
const followed = (last: number, seen: number, following = true): ThreadSummary => ({
  ...summary(1, last),
  recentRepliers: [{ userId: "grace", name: "Grace" }],
  following,
  lastSeenSequence: seen,
});
const threadOf = (thread: ThreadSummary) => views([message(7, thread)])[0]?.thread ?? null;

describe("a thread's seen position and New", () => {
  it("is New for a followed thread with someone else's reply past what was seen", () => {
    expect(threadOf(followed(9, 7))?.hasNew).toBe(true);
    expect(threadOf(followed(9, 9))?.hasNew).toBe(false);
    expect(threadOf(followed(9, 0, false))?.hasNew).toBe(false);
    expect(
      threadOf({ ...followed(9, 7), recentRepliers: [{ userId: "ada", name: "Ada" }] })?.hasNew,
    ).toBe(false);
  });

  it("moves the seen position forward on its own, whichever summary is newer", () => {
    const seenNewer = threadOf(followed(9, 9));
    const repliedLater = threadOf(followed(10, 7));
    // A newer reply, read before the person saw the thread: the reply
    // counts, the seen position stays.
    const merged = mergeSummaries(seenNewer, repliedLater, "ada");
    expect([merged?.lastReplySequence, merged?.lastSeenSequence, merged?.hasNew]).toEqual([
      10,
      9,
      true,
    ]);
    // An older answer brings nothing back, and changes nothing.
    expect(mergeSummaries(seenNewer, threadOf(followed(9, 3)), "ada")).toBe(seenNewer);
    // Following never goes back.
    expect(mergeSummaries(seenNewer, threadOf(followed(9, 0, false)), "ada")).toBe(seenNewer);
  });

  it("moves one parent's seen position by its id, and leaves the list alone otherwise", () => {
    const list = views([message(1), message(7, followed(9, 2)), message(11)]);
    const seen = withThreadSeen(list, uuid(7), 9, "ada");
    expect(seen[1]?.thread).toMatchObject({ lastSeenSequence: 9, hasNew: false, following: true });
    expect(seen[0]).toBe(list[0]);
    expect(withThreadSeen(seen, uuid(7), 4, "ada")).toBe(seen);
    expect(withThreadSeen(list, uuid(11), 9, "ada")).toBe(list);
  });
});

describe("repliesInSpan", () => {
  it("is the replies of one thread inside the span, in order of position", () => {
    const messages = [
      reply(9, 2, summary(3, 9)),
      message(5),
      reply(3, 2, summary(1, 3)),
      reply(4, 1, summary(1, 4)),
      reply(12, 2, summary(4, 12)),
    ];
    expect(
      repliesInSpan(messages, uuid(2), { first: asPosition(3), last: asPosition(10) }).map(
        (entry) => entry.sequence,
      ),
    ).toEqual([3, 9]);
  });
});

/** Message `sequence`, edited to `text`, taking change `change`. */
const edited = (sequence: number, change: number, text: string): PlacedMessage => ({
  ...message(sequence),
  text,
  change,
  editedAt: at(1000 + change),
});

describe("edited messages", () => {
  it("show their edit, and whether the person may edit them", () => {
    const own: Message = {
      ...edited(1, 2, "Fixed"),
      author: { _tag: "Person", userId: "ada", name: "Ada", image: null },
    };
    const view = toMessageView(own, "ada");
    expect(view.change).toBe(2);
    expect(view.editedAt).toBe(DateTime.formatIso(at(1002)));
    expect(view.canEdit).toBe(true);
    // Someone else's, or a message from a server from before edits.
    expect(toMessageView(message(1), "ada")).toMatchObject({
      change: 0,
      editedAt: null,
      canEdit: false,
    });
    const line: Message = {
      ...own,
      event: { _tag: "PeopleAdded", people: [], sharedHistory: false },
    };
    expect(toMessageView(line, "ada").canEdit).toBe(false);
    // Their own from Slack: Zeke changes it in Slack as them.
    const fromSlack = toMessageView({ ...own, fromSlack: true }, "ada");
    expect(fromSlack.canEdit).toBe(true);
    expect(fromSlack.fromSlack).toBe(true);
    expect("fromSlack" in toMessageView(own, "ada")).toBe(false);
    // What did not reach Slack shows on it; not on a deleted one.
    expect(toMessageView({ ...own, slackNotSent: true }, "ada").slackNotSent).toBe(true);
    expect("slackNotSent" in toMessageView(own, "ada")).toBe(false);
  });

  it("take a file's media from a copy of the same change that says it, never lose it to one that does not", () => {
    const file = {
      id: uuid(900),
      name: "clip.mp4",
      size: 4096,
      kind: null,
      width: 1280,
      height: 720,
      hasPreview: true,
    };
    // As an app before media saved it, then as the server answers it now.
    const saidNone = toMessageView({ ...message(1), files: [file] }, "ada");
    const saidMedia = toMessageView(
      { ...message(1), files: [{ ...file, media: { kind: "mp4", durationMillis: 12_000 } }] },
      "ada",
    );
    const taken = newerMessage(saidNone, saidMedia, "ada", none);
    expect(taken.files?.[0]?.media?.kind).toBe("mp4");
    expect(newerMessage(taken, saidNone, "ada", none)).toBe(taken);
    expect(newerMessage(saidNone, saidNone, "ada", none)).toBe(saidNone);
  });

  it("take why a Slack file stays in Slack from a copy of the same change that says it, never lose it", () => {
    const file = {
      position: 0,
      name: "setup.exe",
      size: 300,
      state: "in-slack",
      link: null,
    } as const;
    const saidNone = toMessageView({ ...message(1), slackFiles: [file] }, "ada");
    const saidReason = toMessageView(
      { ...message(1), slackFiles: [{ ...file, reason: "blocked" }] },
      "ada",
    );
    const taken = newerMessage(saidNone, saidReason, "ada", none);
    expect(taken.slackFiles?.[0]?.reason).toBe("blocked");
    expect(newerMessage(taken, saidNone, "ada", none)).toBe(taken);
    expect(newerMessage(saidNone, saidNone, "ada", none)).toBe(saidNone);
  });

  it("keep the copy with the larger change, whichever arrived later, its summary whole after a delete", () => {
    const older = toMessageView(
      { ...message(1), thread: { ...summary(3, 9), following: true, lastSeenSequence: 9 } },
      "ada",
    );
    // Read after reply 9 was deleted: fewer replies, an earlier last reply.
    const newer = toMessageView({ ...edited(1, 4, "Fixed"), thread: summary(2, 8) }, "ada");
    const deletedNine = new Map([[9, uuid(9)]]);
    const taken = newerMessage(older, newer, "ada", deletedNine);
    expect(taken.text).toBe("Fixed");
    expect(taken.thread?.replyCount).toBe(2);
    expect(taken.thread?.lastReplySequence).toBe(8);
    // What the person has seen still moves forward on its own.
    expect(taken.thread?.lastSeenSequence).toBe(9);
    expect(taken.thread?.following).toBe(true);
    expect(newerMessage(taken, older, "ada", deletedNine)).toBe(taken);
    expect(newerMessage(newer, newer, "ada", none)).toBe(newer);
    // The last reply deleted: no thread left.
    const noThread = toMessageView(edited(1, 5, "Fixed"), "ada");
    expect(newerMessage(taken, noThread, "ada", new Map([[8, uuid(8)]])).thread).toBeNull();
  });

  it("keep a summary a reply read since moved forward, over a copy with a larger change", () => {
    // The parent at change 0 with reply 100 counted from the feed; an
    // edit's copy (change 5) read before reply 100.
    const held = toMessageView({ ...message(1), thread: summary(4, 100) }, "ada");
    const editedCopy = toMessageView({ ...edited(1, 5, "Fixed"), thread: summary(3, 90) }, "ada");
    const taken = newerMessage(held, editedCopy, "ada", none);
    expect(taken.text).toBe("Fixed");
    expect([taken.thread?.replyCount, taken.thread?.lastReplySequence]).toEqual([4, 100]);
    // A newer copy naming the same last reply brings its count whole: a
    // delete of another reply lowered it.
    const fewer = toMessageView({ ...edited(1, 7, "Fixed"), thread: summary(3, 100) }, "ada");
    expect(newerMessage(taken, fewer, "ada", none).thread?.replyCount).toBe(3);
    // A copy of the same change, read after reply 100 was deleted, brings
    // its summary whole once the state knows of that delete, and nothing
    // else of it.
    const sameChange = toMessageView({ ...edited(1, 5, "Other"), thread: summary(3, 90) }, "ada");
    expect(newerMessage(taken, sameChange, "ada", none)).toBe(taken);
    const afterDelete = newerMessage(taken, sameChange, "ada", new Map([[100, uuid(100)]]));
    expect(afterDelete.text).toBe("Fixed");
    expect([afterDelete.thread?.replyCount, afterDelete.thread?.lastReplySequence]).toEqual([
      3, 90,
    ]);
  });

  it("take an older copy's summary, never its text, once the last reply held is known deleted", () => {
    // The parent's edit (change 3) was answered before the delete of reply
    // 9 (changes 1 and 2) that it already counted.
    const held = toMessageView({ ...edited(1, 3, "Newest"), thread: summary(2, 9) }, "ada");
    const deleteCopy = toMessageView({ ...edited(1, 2, "Older"), thread: summary(1, 8) }, "ada");
    expect(newerMessage(held, deleteCopy, "ada", none)).toBe(held);
    const taken = newerMessage(held, deleteCopy, "ada", new Map([[9, uuid(9)]]));
    expect(taken.text).toBe("Newest");
    expect(taken.change).toBe(3);
    expect([taken.thread?.replyCount, taken.thread?.lastReplySequence]).toEqual([1, 8]);
    // A copy never changed was read before any delete: it brings nothing back.
    const unchanged = toMessageView({ ...message(1), thread: summary(1, 8) }, "ada");
    expect(newerMessage(held, unchanged, "ada", new Map([[9, uuid(9)]]))).toBe(held);
  });

  it("merge by change, and a page read before an edit never puts the older text back", () => {
    const loaded = views([message(1), edited(2, 1, "Fixed"), message(3)]);
    const page = views([message(2), message(3), edited(4, 2, "Also fixed")]);
    const merged = mergeByPosition(loaded, page, "ada", none);
    expect(merged.map((entry) => entry.text)).toEqual([
      "Message 1",
      "Fixed",
      "Message 3",
      "Also fixed",
    ]);
    expect(merged[0]).toBe(loaded[0]);
    // Replacing the run keeps the newer copy too.
    const replaced = withSummariesKeptFrom(views([message(2), message(3)]), loaded, "ada", none);
    expect(replaced.map((entry) => entry.text)).toEqual(["Fixed", "Message 3"]);
  });

  it("take copies read after a change by id, and replies show their parent's new text", () => {
    const alsoSent = reply(2, 1, summary(1, 2));
    const list = views([
      message(1),
      alsoSent.reply === null
        ? alsoSent
        : { ...alsoSent, reply: { ...alsoSent.reply, alsoInChannel: true } },
      message(3),
    ]);
    const changed = new Map([[uuid(1), toMessageView(edited(1, 1, "Parent, fixed"), "ada")]]);
    const next = withChangedMessages(list, changed, "ada", none);
    expect(next[0]?.text).toBe("Parent, fixed");
    expect(next[1]?.reply?.parentExcerpt).toBe("Parent, fixed");
    expect(next[2]).toBe(list[2]);
    // An older copy changes nothing, its text included.
    const older = new Map([[uuid(1), toMessageView(message(1), "ada")]]);
    expect(withChangedMessages(next, older, "ada", none)).toBe(next);
    expect(withChangedMessages(list, new Map(), "ada", none)).toBe(list);
  });

  it("hold no excerpt on a plain reply, and take a reply's newer excerpt when it is read again", () => {
    const plain = toMessageView(reply(2, 1, summary(1, 2)), "ada");
    expect(plain.reply?.parentExcerpt).toBe("");
    expect(plain.reply?.parentExcerptCut).toBe(false);
    const alsoSent = (excerpt: string): Message => {
      const base = reply(3, 1, summary(2, 3));
      return base.reply === null
        ? base
        : {
            ...base,
            reply: { ...base.reply, alsoInChannel: true, parentExcerpt: excerpt },
          };
    };
    const held = toMessageView(alsoSent("Before"), "ada");
    expect(held.reply?.parentExcerpt).toBe("Before");
    // The same change read again, with the parent's newer text.
    const reread = newerMessage(held, toMessageView(alsoSent("After"), "ada"), "ada", none);
    expect(reread.reply?.parentExcerpt).toBe("After");
    expect(reread.text).toBe(held.text);
    // Nothing new: the very same object.
    expect(newerMessage(held, toMessageView(alsoSent("Before"), "ada"), "ada", none)).toBe(held);
    const merged = mergeByPosition([held], [toMessageView(alsoSent("After"), "ada")], "ada", none);
    expect(merged[0]?.reply?.parentExcerpt).toBe("After");
  });
});

describe("deleted messages", () => {
  it("never take a summary whose last reply is known deleted", () => {
    const list = views([message(1, summary(1, 2))]);
    const stale = summariesIn([reply(3, 1, summary(2, 3))], "ada", new Map([[3, uuid(3)]]));
    expect(withNewerSummaries(list, stale, "ada")).toBe(list);
    const fresh = summariesIn([reply(4, 1, summary(2, 4))], "ada", new Map([[3, uuid(3)]]));
    expect(withNewerSummaries(list, fresh, "ada")[0]?.thread?.replyCount).toBe(2);
  });

  it("show deleted with no author or text, offer nothing, and empty every reply's excerpt", () => {
    const deletedParent: Message = {
      ...message(1, summary(1, 2)),
      text: "",
      author: null,
      change: 3,
      deletedAt: at(3),
    };
    const view = toMessageView(deletedParent, "ada");
    expect(view).toMatchObject({
      deleted: true,
      canEdit: false,
    });
    const plain = views([reply(2, 1, summary(1, 2))]);
    const next = withChangedMessages(plain, new Map([[uuid(1), view]]), "ada", none);
    expect(next[0]?.reply?.parentExcerpt).toBe("");
  });
});

/** A message from someone only in Slack (or an app) named `name`, at `change`. */
const fromSlack = (name: string, kind: "person" | "app" = "person", change = 0): PlacedMessage => ({
  ...message(1),
  author: null,
  slackAuthor: { slackPersonId: "s-dana", name, kind, company: null, hasPicture: false },
  change,
});

describe("mentions of someone only in Slack", () => {
  it("say so to the window, and a person with no `slack` stays a person like any other", () => {
    const jonah = { userId: uuid(900), name: "Jonah Park" };
    const view = toMessageView(
      {
        ...message(1),
        mentions: {
          people: [
            { userId: "ada", name: "Ada" },
            { ...jonah, slack: true },
          ],
          channel: false,
          here: false,
        },
      },
      "ada",
    );
    expect(view.mentions?.people).toEqual([
      { userId: "ada", name: "Ada" },
      { ...jonah, slack: true },
    ]);
    const before = toMessageView(
      { ...message(2), mentions: { people: [jonah], channel: false, here: false } },
      "ada",
    );
    expect(before.mentions?.people).toEqual([jonah]);
  });

  it("are written by name in the excerpt of a reply to a parent edited since", () => {
    const jonah = { userId: uuid(900), name: "Jonah Park" };
    const alsoSent = reply(2, 1, summary(1, 2));
    const list = views([
      message(1),
      alsoSent.reply === null
        ? alsoSent
        : { ...alsoSent, reply: { ...alsoSent.reply, alsoInChannel: true } },
    ]);
    const parent: PlacedMessage = {
      ...edited(1, 1, `Ask <@${jonah.userId}>`),
      mentions: { people: [{ ...jonah, slack: true }], channel: false, here: false },
    };
    const next = withChangedMessages(
      list,
      new Map([[uuid(1), toMessageView(parent, "ada")]]),
      "ada",
      none,
    );
    expect(next[0]?.text).toBe(`Ask <@${jonah.userId}>`);
    expect(next[1]?.reply?.parentExcerpt).toBe("Ask @Jonah Park");
  });
});

describe("a Slack author's name", () => {
  it("is their Slack name, or a label when Slack gave none, so the row and its initial never read empty", () => {
    expect(toMessageView(fromSlack("Dana Okafor"), "ada").slackAuthor?.name).toBe("Dana Okafor");
    expect(toMessageView(fromSlack(""), "ada").slackAuthor?.name).toBe("Slack user");
    expect(toMessageView(fromSlack("   "), "ada").slackAuthor?.name).toBe("Slack user");
    expect(toMessageView(fromSlack("", "app"), "ada").slackAuthor?.name).toBe("Slack app");
  });
});

describe("files from and to Slack", () => {
  const files: Message["slackFiles"] = [
    { position: 0, name: "photo.png", size: 1200, state: "copying", link: null },
    {
      position: 1,
      name: "plan.key",
      size: null,
      state: "in-slack",
      link: "https://acme.slack.com/files/U1/F1/plan.key",
    },
    { position: 2, name: "doc", size: 10, state: "in-slack", link: "https://example.com/doc" },
    // A server could say a file on its way may be downloaded: it may not.
    { position: 3, name: "clip.mov", size: 9, state: "copying", link: null, downloadable: true },
    { position: 4, name: "big.mov", size: 9, state: "in-slack", link: null, downloadable: true },
    // Why a file stays in Slack shows only for one left there.
    { position: 5, name: "setup.exe", size: 9, state: "in-slack", link: null, reason: "blocked" },
    { position: 6, name: "a.mov", size: 9, state: "copying", link: null, reason: "too-large" },
  ];

  it("shows a message's Slack files with their addresses only when they open Slack, and which download", () => {
    const view = toMessageView({ ...message(1), slackFiles: files }, "ada");
    expect(view.slackFiles).toStrictEqual([
      {
        position: 0,
        name: "photo.png",
        size: 1200,
        state: "copying",
        link: null,
        downloadable: false,
      },
      {
        position: 1,
        name: "plan.key",
        size: null,
        state: "in-slack",
        link: "https://acme.slack.com/files/U1/F1/plan.key",
        downloadable: false,
      },
      { position: 2, name: "doc", size: 10, state: "in-slack", link: null, downloadable: false },
      { position: 3, name: "clip.mov", size: 9, state: "copying", link: null, downloadable: false },
      { position: 4, name: "big.mov", size: 9, state: "in-slack", link: null, downloadable: true },
      {
        position: 5,
        name: "setup.exe",
        size: 9,
        state: "in-slack",
        link: null,
        downloadable: false,
        reason: "blocked",
      },
      { position: 6, name: "a.mov", size: 9, state: "copying", link: null, downloadable: false },
    ]);
    expect(JSON.stringify(view)).not.toContain("example.com");
    expect("slackFiles" in toMessageView({ ...message(1), slackFiles: [] }, "ada")).toBe(false);
    expect("slackFiles" in toMessageView(message(1), "ada")).toBe(false);
    expect(
      "slackFiles" in toMessageView({ ...message(1), slackFiles: files, deletedAt: at(3) }, "ada"),
    ).toBe(false);
  });
});

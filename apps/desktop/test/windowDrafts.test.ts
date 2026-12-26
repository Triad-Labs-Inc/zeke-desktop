import { draftKeyOf } from "@zeke/shared/draftKeys";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  beingWrittenMillis,
  type KeepDraftAnswer,
  type KeptDraft,
  longestKeptDraft,
} from "../src/draftsIpc.ts";
import {
  longestUntoldMillis,
  makeWindowDrafts,
  tellAgainMillis,
  tellPauseMillis,
} from "../src/renderer/lib/windowDrafts.ts";
import { type FakeDraftsOptions, fakeDraftsApi } from "./fakeDrafts.ts";

/** The window's own copy of the drafts (`windowDrafts.ts`), over a fake main process. */

const box = (channelId: string, more: Partial<KeptDraft["box"]> = {}): KeptDraft["box"] => ({
  accountId: "u-ada",
  workspaceId: "w-engine",
  channelId,
  parentMessageId: null,
  ...more,
});
const general = box("c-general");
const key = draftKeyOf(general);
const linus = { userId: "u-linus", name: "Linus Torvalds" };
let made = 0;
/** A new id for a draft made elsewhere. */
const nextId = () => {
  made += 1;
  return `there-${made}`;
};
const kept = (place: KeptDraft["box"], text: string, minute = 0): KeptDraft => ({
  box: place,
  draftId: nextId(),
  text,
  picked: [],
  changedAt: new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString(),
});
const elsewhere = (text: string) => ({
  draftId: nextId(),
  text,
  picked: [],
  changedAt: new Date().toISOString(),
});

const start = async (options: FakeDraftsOptions = {}) => {
  const main = fakeDraftsApi(options);
  const drafts = makeWindowDrafts(main.api);
  const stop = drafts.start();
  await vi.advanceTimersByTimeAsync(0);
  return { main, drafts, stop };
};
const pass = (millis: number) => vi.advanceTimersByTimeAsync(millis);
const textsOf = (main: ReturnType<typeof fakeDraftsApi>) => main.keptCalls.map(({ text }) => text);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("what a key costs", () => {
  it("calls the main process once the typing pauses, and nobody at a key", async () => {
    const { main, drafts } = await start();
    drafts.open(key);
    const listener = vi.fn<() => void>();
    drafts.subscribe(listener);
    for (let length = 1; length <= 10; length += 1) {
      drafts.setDraft(key, "a".repeat(length));
      await pass(20);
    }
    expect(textsOf(main)).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
    await pass(tellPauseMillis);
    expect(textsOf(main)).toEqual(["a".repeat(10)]);
    await pass(60_000);
    expect(textsOf(main)).toHaveLength(1);
  });

  it("tells of someone who never pauses every two seconds", async () => {
    const { main, drafts } = await start();
    for (let length = 1; length <= 100; length += 1) {
      drafts.setDraft(key, "a".repeat(length));
      await pass(100);
    }
    expect(textsOf(main).length).toBeGreaterThanOrEqual(4);
    expect(textsOf(main).length).toBeLessThanOrEqual(10_000 / longestUntoldMillis + 1);
  });

  it("tells at once when the person leaves the box, and again only after another key", async () => {
    const { main, drafts } = await start();
    const close = drafts.open(key);
    drafts.setDraft(key, "Half a thou");
    drafts.leave(key);
    expect(main.keptCalls).toHaveLength(1);
    expect(main.keptCalls[0]).toMatchObject({
      box: general,
      text: "Half a thou",
      picked: [],
      isLeft: true,
    });
    await pass(1_000);
    drafts.leave(key);
    close();
    await pass(1_000);
    expect(main.keptCalls).toHaveLength(1);
  });

  it("tells of everything when Zeke closes, and answers once it is kept", async () => {
    const answer = Promise.withResolvers<KeepDraftAnswer>();
    const { main, drafts } = await start({ answerKeep: () => answer.promise });
    drafts.setDraft(key, "One");
    drafts.setDraft(draftKeyOf(box("c-design")), "Two");
    const done = vi.fn<() => void>();
    void drafts.tellAll().then(done);
    expect(textsOf(main)).toEqual(["One", "Two"]);
    await pass(0);
    expect(done).not.toHaveBeenCalled();
    answer.resolve({ onDisk: true, draftId: null });
    await pass(0);
    expect(done).toHaveBeenCalled();
  });
});

describe("a change from elsewhere", () => {
  it("never shows in a box someone types in, and shows once they have stopped", async () => {
    const { main, drafts } = await start();
    drafts.open(key);
    drafts.setDraft(key, "Mine");
    // Before the main process heard of it, and after.
    main.pushDrafts(general, elsewhere("Theirs, early"));
    expect(drafts.draftOf(key)).toBe("Mine");
    await pass(1_000);
    main.pushDrafts(general, elsewhere("Theirs"));
    await pass(beingWrittenMillis - 2_000);
    expect(drafts.draftOf(key)).toBe("Mine");
    const seen = drafts.replacedCountOf(key);
    await pass(2_000);
    expect(drafts.draftOf(key)).toBe("Theirs");
    expect(drafts.replacedCountOf(key)).toBe(seen + 1);
  });

  it("gives way to the next key, which keeps the person's own words", async () => {
    const { main, drafts } = await start();
    drafts.open(key);
    drafts.setDraft(key, "Mine");
    await pass(1_000);
    main.pushDrafts(general, null);
    drafts.setDraft(key, "Mine too");
    await pass(beingWrittenMillis * 2);
    expect(drafts.draftOf(key)).toBe("Mine too");
    expect(textsOf(main)).toEqual(["Mine", "Mine too"]);
  });

  it("shows at once in a box nobody types in, on screen or not", async () => {
    const { main, drafts } = await start({ drafts: [kept(general, "Old")] });
    expect(drafts.draftOf(key)).toBe("Old");
    drafts.open(key);
    main.pushDrafts(general, elsewhere("New"));
    expect(drafts.draftOf(key)).toBe("New");
    const design = box("c-design");
    main.pushDrafts(design, elsewhere("There"));
    expect(drafts.draftOf(draftKeyOf(design))).toBe("There");
    // The main process already has all of it.
    await pass(5_000);
    expect(main.keptCalls).toEqual([]);
  });

  it("empties the box when the draft goes with a sign-out or a workspace left", async () => {
    const { main, drafts } = await start();
    const close = drafts.open(key);
    drafts.setDraft(key, "Mine");
    close();
    await pass(0);
    main.pushDrafts(general, null);
    expect(drafts.draftOf(key)).toBe("");
    expect(drafts.kept()).toEqual([]);
  });

  it.each([null, elsewhere("Theirs")])(
    "wins over words told before it when the person only leaves the box",
    async (theirs) => {
      const { main, drafts } = await start();
      const close = drafts.open(key);
      drafts.setDraft(key, "Sent from the phone since");
      await pass(1_000);
      main.pushDrafts(general, theirs);
      drafts.leave(key);
      await drafts.tellAll();
      expect(drafts.draftOf(key)).toBe("Sent from the phone since");
      close();
      expect(drafts.draftOf(key)).toBe(theirs?.text ?? "");
      await pass(beingWrittenMillis * 2);
      expect(textsOf(main)).toEqual(["Sent from the phone since"]);
      expect(main.keptDrafts.get(key)?.text).toBe(theirs?.text);
    },
  );

  it("ends with what the main process kept when both changed at once", async () => {
    const { main, drafts } = await start();
    const close = drafts.open(key);
    drafts.setDraft(key, "Mine");
    // The other device's words come in while the call that tells of these is out.
    close();
    main.pushDrafts(general, elsewhere("Theirs"));
    await pass(beingWrittenMillis);
    expect(drafts.draftOf(key)).toBe(main.keptDrafts.get(key)?.text);
  });
});

describe("a message on its way", () => {
  it("never comes back into the box, whatever arrives first", async () => {
    const { main, drafts } = await start();
    drafts.open(key);
    drafts.setDraft(key, "Send me");
    await pass(1_000);
    drafts.handOver(key, false);
    expect(drafts.draftOf(key)).toBe("");
    drafts.sent(key);
    expect(drafts.kept()).toEqual([]);
    main.pushDrafts(general, null);
    await pass(beingWrittenMillis * 2);
    expect(drafts.draftOf(key)).toBe("");
    // And it is not told as an emptied box, which would delete a draft that is being sent.
    expect(textsOf(main)).toEqual(["Send me"]);
  });

  it("keeps what is typed after it, told only once it is answered", async () => {
    const { main, drafts } = await start();
    drafts.open(key);
    drafts.setDraft(key, "First");
    drafts.handOver(key, false);
    drafts.setDraft(key, "Second");
    drafts.leave(key);
    await pass(5_000);
    expect(textsOf(main)).toEqual(["First"]);
    drafts.sent(key);
    await pass(tellPauseMillis);
    expect(textsOf(main)).toEqual(["First", "Second"]);
    expect(drafts.draftOf(key)).toBe("Second");
  });

  it("is told up to its last word just before it is sent, as no draft to list or to save", async () => {
    const { main, drafts } = await start();
    drafts.open(key);
    drafts.setDraft(key, "One line");
    await pass(tellPauseMillis);
    drafts.setDraft(key, "One line, and the last");
    const draftId = drafts.handOver(key, false);
    expect(main.keptCalls).toHaveLength(2);
    expect(main.keptCalls[1]).toMatchObject({
      draftId,
      text: "One line, and the last",
      isLeft: false,
      goesOut: "now",
    });
    // Its draft was begun in this box: no row shows for the moment it takes.
    await pass(0);
    expect(drafts.kept()).toEqual([]);
    drafts.sent(key);
    await pass(beingWrittenMillis * 2);
    expect(drafts.kept()).toEqual([]);
    expect(main.keptCalls).toHaveLength(2);
  });

  it.each(["emptied", "sent again"])(
    "put back takes the place of the draft it was at once, also when it is %s then",
    async (next) => {
      const { main, drafts } = await start();
      drafts.open(key);
      drafts.setDraft(key, "A caption");
      const first = drafts.handOver(key, true);
      await pass(0);
      expect(main.keptDrafts.get(key)?.draftId).toBe(first);
      drafts.putBack(key, "A caption", []);
      let again: string | null = null;
      if (next === "emptied") {
        drafts.setDraft(key, "");
      } else {
        again = drafts.handOver(key, false);
        drafts.sent(key);
      }
      await pass(0);
      expect(main.keptCalls[1]).toMatchObject({ text: "A caption" });
      expect(main.keptCalls[1]?.draftId).not.toBe(first);
      // What is there after "sent again" goes with the queue, which names it.
      expect(main.keptDrafts.get(key)?.draftId ?? null).toBe(again);
    },
  );

  it("is not put back when its draft was deleted on another device while it waited", async () => {
    const { main, drafts } = await start();
    drafts.open(key);
    drafts.setDraft(key, "Deleted on the phone");
    drafts.handOver(key, true);
    await pass(0);
    main.pushDrafts(general, null);
    drafts.putBack(key, "Deleted on the phone", []);
    await pass(beingWrittenMillis * 2);
    expect(drafts.draftOf(key)).toBe("");
    expect(main.keptDrafts.size).toBe(0);
    expect(main.keptCalls).toHaveLength(1);
  });

  it("is put back though another draft took its place meanwhile", async () => {
    const { main, drafts } = await start();
    drafts.open(key);
    drafts.setDraft(key, "Still wanted");
    drafts.handOver(key, true);
    await pass(0);
    main.pushDrafts(general, elsewhere("Theirs"));
    drafts.putBack(key, "Still wanted", []);
    await pass(0);
    expect(drafts.draftOf(key)).toBe("Still wanted");
    expect(main.keptDrafts.get(key)?.text).toBe("Still wanted");
  });

  it("puts a message not taken back before what was typed since, with its people", async () => {
    const { main, drafts } = await start();
    drafts.setDraft(key, "Ask @Linus Torvalds");
    drafts.setPicked(key, [linus]);
    drafts.handOver(key, false);
    drafts.setDraft(key, "More");
    drafts.putBack(key, "Ask @Linus Torvalds", [linus]);
    expect(drafts.draftOf(key)).toBe("Ask @Linus Torvalds\nMore");
    expect(drafts.pickedOf(key)).toEqual([linus]);
    await pass(tellPauseMillis);
    expect(main.keptCalls.at(-1)).toMatchObject({
      text: "Ask @Linus Torvalds\nMore",
      picked: [linus],
    });
  });
});

const keyIn = (channelId: string) => draftKeyOf(box(channelId));

describe("the list", () => {
  it("has every draft with words, newest first", async () => {
    const { drafts } = await start({
      drafts: [
        kept(general, "Oldest", 1),
        kept(box("c-design"), "Newest", 3),
        kept(box("c-general", { parentMessageId: "m-1" }), "In a thread", 2),
      ],
    });
    expect(drafts.kept().map(({ text }) => text)).toEqual(["Newest", "In a thread", "Oldest"]);
    expect(drafts.kept()).toBe(drafts.kept());
  });

  it("leaves out one begun in the box on screen, until the person leaves it", async () => {
    const { drafts } = await start({ drafts: [kept(box("c-design"), "There before")] });
    const close = drafts.open(keyIn("c-general"));
    drafts.open(keyIn("c-design"));
    drafts.setDraft(keyIn("c-general"), "Being written");
    drafts.setDraft(keyIn("c-design"), "There before, and longer");
    await pass(1_000);
    expect(drafts.kept().map(({ text }) => text)).toEqual(["There before, and longer"]);
    close();
    expect(drafts.kept()).toHaveLength(2);
  });

  it("deletes one at once, also from its box, and never tells of it again", async () => {
    const { main, drafts } = await start();
    drafts.setDraft(key, "Not this");
    await pass(1_000);
    drafts.setDraft(key, "Not this either");
    const [row] = drafts.kept();
    const deleted = drafts.remove(row!);
    expect(drafts.kept()).toEqual([]);
    expect(await deleted).toBe(true);
    await pass(beingWrittenMillis * 2);
    expect(drafts.draftOf(key)).toBe("");
    expect(main.deletedDrafts).toEqual([{ box: general, draftId: row?.draftId, text: "Not this" }]);
    expect(textsOf(main)).toEqual(["Not this"]);
  });
});

describe("words that could be lost", () => {
  it("stay apart by account, workspace, channel and thread", async () => {
    const { drafts } = await start();
    const places = [
      general,
      box("c-general", { accountId: "u-grace" }),
      box("c-general", { workspaceId: "w-other" }),
      box("c-general", { parentMessageId: "m-1" }),
    ];
    for (const [index, place] of places.entries()) {
      drafts.setDraft(draftKeyOf(place), `Words ${index}`);
    }
    await pass(1_000);
    expect(places.map((place) => drafts.draftOf(draftKeyOf(place)))).toEqual([
      "Words 0",
      "Words 1",
      "Words 2",
      "Words 3",
    ]);
  });

  it("are the newest told, also when a change comes before the answer with all of them", async () => {
    const main = fakeDraftsApi({ drafts: [kept(general, "Old"), kept(box("c-design"), "Gone")] });
    const old = main.api.getDrafts();
    const answer = Promise.withResolvers<ReadonlyArray<KeptDraft>>();
    const drafts = makeWindowDrafts({ ...main.api, getDrafts: () => answer.promise });
    drafts.start();
    main.pushDrafts(general, elsewhere("New"));
    main.pushDrafts(box("c-design"), null);
    await pass(1_000);
    expect(drafts.isRead()).toBe(false);
    answer.resolve(await old);
    await pass(0);
    expect(drafts.isRead()).toBe(true);
    expect(drafts.kept().map(({ text }) => text)).toEqual(["New"]);
    expect(drafts.draftOf(key)).toBe("New");
    expect(drafts.draftOf(keyIn("c-design"))).toBe("");
  });

  it("are said to be so only while the disk does not have them", async () => {
    let onDisk = false;
    const { drafts } = await start({
      answerKeep: ({ draftId }) => Promise.resolve({ onDisk, draftId }),
    });
    drafts.setDraft(key, "On no disk");
    await pass(tellPauseMillis);
    expect(drafts.wouldLoseText()).toBe(true);
    onDisk = true;
    // Asked once more before an update, without another key.
    await drafts.tellAll();
    expect(drafts.wouldLoseText()).toBe(false);
  });

  it("are told again a little later when they were not kept, with no other key", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let answers = 0;
    const { main, drafts } = await start({
      answerKeep: ({ draftId }) => {
        answers += 1;
        return answers === 1
          ? Promise.reject(new Error("Not now"))
          : Promise.resolve(answers === 2 ? null : { onDisk: true, draftId });
      },
    });
    drafts.setDraft(key, "Words");
    await pass(tellPauseMillis);
    expect(drafts.wouldLoseText()).toBe(true);
    // Nothing from elsewhere takes their place meanwhile.
    main.pushDrafts(general, null);
    expect(drafts.draftOf(key)).toBe("Words");
    await pass(tellAgainMillis * 2);
    expect(textsOf(main)).toEqual(["Words", "Words", "Words"]);
    expect(drafts.wouldLoseText()).toBe(false);
    expect(main.keptDrafts.get(key)?.text).toBe("Words");
  });

  it("are on the disk as a draft while their message waits for its files", async () => {
    let onDisk = true;
    const { main, drafts } = await start({
      answerKeep: ({ draftId }) => Promise.resolve({ onDisk, draftId }),
    });
    drafts.setDraft(key, "With a large file");
    const draftId = drafts.handOver(key, true);
    expect(main.keptCalls).toMatchObject([{ text: "With a large file", draftId }]);
    await pass(60_000);
    expect(main.keptDrafts.get(key)?.text).toBe("With a large file");
    expect(drafts.wouldLoseText()).toBe(false);
    drafts.sent(key);
    onDisk = false;
    drafts.setDraft(key, "And one for no disk");
    drafts.handOver(key, true);
    await pass(0);
    expect(drafts.wouldLoseText()).toBe(true);
  });

  it("stay in the box when they are too long to keep, or the main process does not answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let fails = true;
    const { main, drafts } = await start({
      answerKeep: ({ draftId }) =>
        fails ? Promise.reject(new Error("Not now")) : Promise.resolve({ onDisk: true, draftId }),
    });
    const long = "a".repeat(longestKeptDraft + 1);
    drafts.setDraft(key, long);
    await pass(beingWrittenMillis * 2);
    expect(main.keptCalls).toEqual([]);
    expect(drafts.draftOf(key)).toBe(long);
    expect(drafts.wouldLoseText()).toBe(true);
    drafts.setDraft(key, "Short");
    await pass(tellPauseMillis);
    expect(drafts.draftOf(key)).toBe("Short");
    expect(drafts.wouldLoseText()).toBe(true);
    fails = false;
    drafts.setDraft(key, "Shorter");
    await pass(tellPauseMillis);
    expect(drafts.wouldLoseText()).toBe(false);
    expect(drafts.draftOf(key)).toBe("Shorter");
    // The error never names a word of the draft.
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("Short");
  });
});

describe("a draft emptied by hand", () => {
  it.each(["sent", "emptied too"])(
    "stays over, though what was typed after it was %s at once",
    async (next) => {
      const { main, drafts } = await start({ drafts: [kept(general, "Old words")] });
      drafts.open(key);
      drafts.setDraft(key, "");
      drafts.setDraft(key, "New");
      if (next === "sent") {
        drafts.handOver(key, false);
        drafts.sent(key);
      } else {
        drafts.setDraft(key, "");
      }
      await pass(beingWrittenMillis * 2);
      expect(drafts.draftOf(key)).toBe("");
      expect(main.keptDrafts.size).toBe(0);
      expect(drafts.kept()).toEqual([]);
    },
  );

  it("is over with its last word: blanks stay in the box alone", async () => {
    const { main, drafts } = await start();
    drafts.open(key);
    drafts.setDraft(key, "Word");
    await pass(tellPauseMillis);
    drafts.setDraft(key, "  ");
    await pass(beingWrittenMillis * 2);
    expect(main.keptDrafts.size).toBe(0);
    expect(drafts.draftOf(key)).toBe("  ");
    main.pushDrafts(general, elsewhere("Theirs"));
    expect(drafts.draftOf(key)).toBe("Theirs");
  });
});

describe("which draft a box holds", () => {
  it("has an id from its first words, the same in every call until it is sent or emptied", async () => {
    const { main, drafts } = await start();
    drafts.setDraft(key, "One");
    await pass(1_000);
    drafts.setDraft(key, "One two");
    await pass(1_000);
    const [first, second] = main.keptCalls.map(({ draftId }) => draftId);
    expect(second).toBe(first);
    expect(drafts.handOver(key, false)).toBe(first);
    drafts.sent(key);
    drafts.setDraft(key, "Another");
    await pass(1_000);
    expect(main.keptCalls.at(-1)?.draftId).not.toBe(first);
    // Emptied, it is told by its own id; what comes after is new.
    drafts.setDraft(key, "");
    await pass(1_000);
    expect(main.keptCalls.at(-1)).toMatchObject({
      text: "",
      draftId: main.keptCalls.at(-2)?.draftId,
    });
    const emptied = main.keptCalls.at(-1)?.draftId;
    drafts.setDraft(key, "A third");
    expect(drafts.handOver(key, false)).not.toBe(emptied);
  });

  it("sends the words on screen as their own draft, though another took its place", async () => {
    const { main, drafts } = await start();
    drafts.open(key);
    drafts.setDraft(key, "Mine");
    await pass(1_000);
    const mine = main.keptCalls[0]?.draftId;
    const theirs = elsewhere("Theirs");
    main.pushDrafts(general, theirs);
    expect(drafts.draftOf(key)).toBe("Mine");
    expect(drafts.handOver(key, false)).toBe(mine);
    drafts.sent(key);
    // The other one is still there, and shows once the person is done here.
    expect(drafts.kept().map(({ draftId }) => draftId)).toEqual([theirs.draftId]);
    await pass(beingWrittenMillis);
    expect(drafts.draftOf(key)).toBe("Theirs");
    expect(drafts.handOver(key, false)).toBe(theirs.draftId);
  });

  it("takes the id the main process gives it when its own was over", async () => {
    const { drafts } = await start({
      answerKeep: () => Promise.resolve({ onDisk: true, draftId: "a-new-one" }),
    });
    drafts.setDraft(key, "Words");
    await pass(1_000);
    expect(drafts.handOver(key, false)).toBe("a-new-one");
  });

  it("puts a text that was not queued back as a new draft", async () => {
    const { main, drafts } = await start();
    drafts.setDraft(key, "Not taken");
    await pass(1_000);
    const first = drafts.handOver(key, false);
    drafts.putBack(key, "Not taken", []);
    await pass(1_000);
    expect(drafts.draftOf(key)).toBe("Not taken");
    expect(drafts.handOver(key, false)).not.toBe(first);
    expect(main.keptCalls.map(({ text }) => text)).toContain("Not taken");
  });

  it("does not put a message back that was deleted while it waited for its files", async () => {
    const { main, drafts } = await start();
    drafts.setDraft(key, "Not this after all");
    drafts.handOver(key, true);
    await pass(0);
    const [row] = drafts.kept();
    void drafts.remove(row!);
    drafts.putBack(key, "Not this after all", []);
    await pass(beingWrittenMillis);
    expect(drafts.draftOf(key)).toBe("");
    expect(main.keptDrafts.size).toBe(0);
  });

  it("keeps the newer words of a draft whose row still read as before", async () => {
    const { main, drafts } = await start({ drafts: [kept(general, "On the row")] });
    drafts.open(key);
    const [row] = drafts.kept();
    drafts.setDraft(key, "On the row, and more");
    await pass(1_000);
    drafts.setDraft(key, "On the row, and more, not told yet");
    expect(await drafts.remove(row!)).toBe(false);
    await pass(beingWrittenMillis);
    expect(drafts.draftOf(key)).toBe("On the row, and more, not told yet");
    expect(main.keptDrafts.get(key)?.text).toBe("On the row, and more, not told yet");
  });

  it("does not delete the draft that took the place of the row's", async () => {
    const { main, drafts } = await start({ drafts: [kept(general, "On the row")] });
    const [row] = drafts.kept();
    main.pushDrafts(general, elsewhere("Took its place"));
    expect(await drafts.remove(row!)).toBe(false);
    await pass(1_000);
    expect(drafts.draftOf(key)).toBe("Took its place");
    expect(drafts.kept().map(({ text }) => text)).toEqual(["Took its place"]);
  });
});

describe("a box the person is in", () => {
  it("is not filled from elsewhere just after they emptied it, by hand or by sending", async () => {
    const { main, drafts } = await start({ drafts: [kept(general, "From yesterday")] });
    drafts.open(key);
    drafts.setDraft(key, "");
    main.pushDrafts(general, elsewhere("Theirs"));
    await pass(5_000);
    expect(drafts.draftOf(key)).toBe("");
    await pass(beingWrittenMillis);
    expect(drafts.draftOf(key)).toBe("Theirs");
    // Sent without a key pressed: long after the last one, and still they are here.
    await pass(beingWrittenMillis * 2);
    drafts.handOver(key, false);
    drafts.sent(key);
    main.pushDrafts(general, elsewhere("Theirs again"));
    await pass(5_000);
    expect(drafts.draftOf(key)).toBe("");
  });

  it("keeps its words while a question about them is open, however long", async () => {
    const { main, drafts } = await start();
    drafts.open(key);
    drafts.setDraft(key, "@channel lunch?");
    await pass(1_000);
    const release = drafts.hold(key);
    main.pushDrafts(general, elsewhere("Theirs"));
    await pass(beingWrittenMillis * 10);
    expect(drafts.draftOf(key)).toBe("@channel lunch?");
    release();
    expect(drafts.draftOf(key)).toBe("Theirs");
  });

  it("does not give back a mention taken out elsewhere, just by being left", async () => {
    const { main, drafts } = await start();
    const close = drafts.open(key);
    drafts.setDraft(key, "Ask @Linus Torvalds");
    drafts.setPicked(key, [linus]);
    await pass(1_000);
    const [told] = main.keptCalls;
    main.pushDrafts(general, { ...elsewhere("Ask @Linus Torvalds"), draftId: told!.draftId });
    drafts.leave(key);
    close();
    await pass(1_000);
    expect(main.keptCalls).toHaveLength(1);
    expect(drafts.pickedOf(key)).toEqual([]);
  });

  it("in one of two windows, is not given old words by the other as that one is left", async () => {
    const main = fakeDraftsApi({});
    const [one, two] = [makeWindowDrafts(main.api), makeWindowDrafts(main.api)];
    one.start();
    two.start();
    await pass(0);
    const leaveOne = one.open(key);
    two.open(key);
    one.setDraft(key, "Begun in one");
    await pass(1_000);
    expect(two.draftOf(key)).toBe("Begun in one");
    two.setDraft(key, "Begun in one, gone on with in two");
    await pass(1_000);
    leaveOne();
    await one.tellAll();
    await pass(beingWrittenMillis * 2);
    for (const drafts of [one, two]) {
      expect(drafts.draftOf(key)).toBe("Begun in one, gone on with in two");
    }
    expect(main.keptDrafts.get(key)?.text).toBe("Begun in one, gone on with in two");
  });
});

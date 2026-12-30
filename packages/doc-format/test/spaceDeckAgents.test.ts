import {
  defaultStudioSlideTheme,
  type StudioSlide,
  type StudioSlideElement,
  type StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { deckToYjsUpdate, writeDeckToYDoc } from "../src/deckYjs.ts";
import { readDeckFromYDoc } from "../src/deckYjsRead.ts";
import {
  applySpaceDeckOps,
  readSpaceDeck,
  readSpaceDeckEditors,
  shownSpaceDeckChanges,
  spaceDeckPage,
  takeBackSpaceDeckRun,
} from "../src/spaceDeckAgents.ts";
import { forgotten, spaceDoc } from "./spaceAgentHarness.ts";

const text = (id: string, words: string, x = 0): StudioSlideElement => ({
  id,
  kind: "text",
  x,
  y: 0,
  width: 400,
  height: 100,
  paragraphs: [{ runs: [{ text: words }] }],
});
const slide = (id: string, ...elements: ReadonlyArray<StudioSlideElement>): StudioSlide => ({
  id,
  title: `Title ${id}`,
  elements,
});
const deckOf = (...slides: ReadonlyArray<StudioSlide>): StudioSlidesDeck => ({
  schemaVersion: 2,
  width: 1280,
  height: 720,
  theme: defaultStudioSlideTheme,
  slides,
});

const usual = () =>
  deckOf(
    slide("s1", text("a", "alpha"), text("b", "beta", 500)),
    slide("s2", text("c", "gamma")),
    slide("s3", text("d", "delta")),
  );

const deckDoc = (deck = usual(), title = "Plan") => {
  const doc = spaceDoc(
    {
      apply: (state, slideOps, next, seen) =>
        applySpaceDeckOps(state, { slideOps, title: next }, seen),
      marks: (update) => spaceDeckPage(readSpaceDeck(update)).marks,
      takeBack: takeBackSpaceDeckRun,
    },
    deckToYjsUpdate(deck),
    title,
  );
  const read = () => readSpaceDeck(doc.now().update).deck;
  return {
    ...doc,
    read,
    /** Jonah's change of the deck as it is, written as his editor does. */
    edit: (change: (slides: Array<StudioSlide>) => ReadonlyArray<StudioSlide>) =>
      doc.jonah((mine) => {
        const before = readDeckFromYDoc(mine);
        writeDeckToYDoc(mine, { ...before, slides: change([...before.slides]) }, before);
      }),
    ids: () => read().slides.map(({ id }) => id),
    words: (id: string) => {
      const element = read()
        .slides.flatMap(({ elements }) => elements)
        .find((each) => each.id === id);
      return element?.kind === "text"
        ? element.paragraphs.map(({ runs }) => runs.map((run) => run.text).join("")).join("\n")
        : undefined;
    },
  };
};
const withWords =
  (id: string, words: string) =>
  (slides: ReadonlyArray<StudioSlide>): ReadonlyArray<StudioSlide> =>
    slides.map((each) => ({
      ...each,
      elements: each.elements.map((element) =>
        element.id === id && element.kind === "text"
          ? { ...element, paragraphs: [{ runs: [{ text: words }] }] }
          : element,
      ),
    }));
const say = (element: string, words: string) => ({
  op: "update_element",
  element,
  set: { text: words },
});

describe("an agent's operations on a Space's deck", () => {
  it("merge with what others do at once, and give what is new random ids", () => {
    const deck = deckDoc();
    const jonah = deck.open();
    const mine = readDeckFromYDoc(jonah);
    writeDeckToYDoc(
      jonah,
      { ...mine, slides: withWords("b", "beta, by Jonah")(mine.slides) },
      mine,
    );
    const { ids, written } = deck.run().agent([
      say("a", "alpha 2"),
      {
        op: "add_slide",
        id: "new",
        after: "s1",
        title: "Risks",
        elements: [{ ...text("t", "one"), id: "t" }],
      },
      {
        op: "add_element",
        slide: "new",
        element: { kind: "shape", shape: "rect", x: 0, y: 200, width: 90, height: 90 },
      },
      { op: "move_slide", slide: "s3", after: null },
    ]);
    deck.sync(jonah);
    expect(deck.words("a")).toBe("alpha 2");
    expect(deck.words("b")).toBe("beta, by Jonah");
    expect(ids["new"]).toMatch(/^slide-[0-9a-f-]{36}$/);
    expect(ids["t"]).toMatch(/^el-[0-9a-f-]{36}$/);
    expect(deck.ids()).toEqual(["s3", "s1", ids["new"], "s2"]);
    expect(deck.read().slides[2]?.elements).toHaveLength(2);
    expect(written.map(({ id }) => id)).toEqual(
      expect.arrayContaining(["a", ids["new"], ids["t"]]),
    );
  });

  it("are refused where someone changed the same since, without a word of what it says now", () => {
    const deck = deckDoc();
    const seen = { title: "Plan", parts: spaceDeckPage(readSpaceDeck(deck.now().update)).marks };
    const vector = Y.decodeStateVector(readSpaceDeck(deck.now().update).stateVector);
    const jonah = deck.edit(withWords("a", "SECRET"));
    deck.state.title = "SECRET plan";
    const answer = applySpaceDeckOps(
      deck.now(),
      {
        slideOps: [say("c", "fine"), say("a", "mine"), { op: "delete_slide", slide: "s1" }],
        title: "Mine",
      },
      seen,
    );
    if (answer.ok) throw new Error("applied");
    expect(answer.problems.map(({ index, code }) => [index, code])).toEqual([
      [null, "version_conflict"],
      [1, "version_conflict"],
      [2, "version_conflict"],
    ]);
    expect(answer.problems[1]?.changedIds).toEqual(["a"]);
    expect(JSON.stringify(answer)).not.toContain("SECRET");
    const [editors] = readSpaceDeckEditors(deck.now().update, ["a"], vector);
    expect([...(editors ?? [])]).toEqual([jonah]);
  });

  it("are refused where the agent never read what they write over", () => {
    const answer = applySpaceDeckOps(
      deckDoc().now(),
      { slideOps: [say("a", "mine")] },
      { title: null, parts: new Map() },
    );
    expect(answer).toMatchObject({
      ok: false,
      problems: [
        { code: "version_conflict", message: expect.stringContaining("no record") as unknown },
      ],
    });
    expect(JSON.stringify(answer)).not.toContain("alpha");
  });

  it("leave a deck without a title be, and never take a picture from elsewhere", () => {
    const deck = deckDoc(usual(), "");
    expect(deck.run().agent([say("a", "x")]).title).toBeNull();
    const picture = { kind: "image", assetId: "stolen", x: 0, y: 0, width: 10, height: 10 };
    for (const op of [
      { op: "add_element", slide: "s1", element: picture },
      { op: "update_slide", slide: "s1", background: { assetId: "stolen" } },
      { op: "add_slide", elements: [picture] },
    ]) {
      expect(deck.ask([op])).toMatchObject({
        ok: false,
        problems: [
          { code: "invalid_payload", message: expect.stringContaining("already") as unknown },
        ],
      });
    }
    const own = deckDoc(
      deckOf(slide("s1", { ...picture, id: "p", assetId: "ours", kind: "image" })),
    );
    expect(
      own.ask([{ op: "add_element", slide: "s1", element: { ...picture, assetId: "ours" } }]).ok,
    ).toBe(true);
  });

  it("never delete what a newer version of Zeke put in", () => {
    const deck = deckDoc();
    deck.jonah((mine) => {
      const elements = mine.getMap<Y.Map<Y.Map<unknown>>>("slides").get("s1")?.get("elements");
      const map = new Y.Map<unknown>();
      elements?.set("el-new", map);
      map.set("kind", "hologram");
    });
    expect(deck.ask([{ op: "delete_slide", slide: "s1" }])).toMatchObject({
      ok: false,
      problems: [{ message: expect.stringContaining("newer version") as unknown }],
    });
    deck.run().agent([{ op: "delete_element", element: "a" }]);
    const elements = deck.open().getMap<Y.Map<Y.Map<unknown>>>("slides").get("s1")?.get("elements");
    expect(elements?.has("el-new")).toBe(true);

    deck.jonah((mine) => {
      mine.getMap<Y.Map<unknown>>("slides").get("s2")?.set("transition", "fade");
    });
    expect(deck.ask([{ op: "delete_slide", slide: "s2" }])).toMatchObject({
      ok: false,
      problems: [{ message: expect.stringContaining("newer version") as unknown }],
    });
    expect(deck.ask([{ op: "delete_slide", slide: "s3" }]).ok).toBe(true);
  });

  it("say what is wrong with them", () => {
    const deck = deckDoc(deckOf(slide("s1", text("a", "alpha"))));
    const why = (op: unknown) => {
      const answer = deck.ask([op]);
      return answer.ok ? null : answer.problems[0]?.message;
    };
    expect(why({ op: "explode" })).toContain("add_slide");
    expect(why({ op: "delete_slide", slide: "s1" })).toContain("at least one slide");
    expect(why({ op: "update_element", element: "a", set: { kind: "shape" } })).toContain("kind");
    expect(why({ op: "update_element", element: "a", set: { color: "red" } })).toContain("color");
    expect(why({ op: "update_element", element: "zz", set: {} })).toContain("zz");
    expect(why("hi")).toContain("object");
  });
});

describe("reading a Space's deck", () => {
  it("comes in pages, and marks only what is shown whole", () => {
    const long = "word ".repeat(3_000).trim();
    const deck = deckOf(slide("s1", text("a", long)), slide("s2", text("c", "gamma")));
    const read = readSpaceDeck(deckToYjsUpdate(deck));
    const page = spaceDeckPage(read);
    expect(page.slides.map(({ number, id }) => [number, id])).toEqual([
      [1, "s1"],
      [2, "s2"],
    ]);
    expect(page.slides[1]?.elements[0]).toMatchObject({ id: "c", text: "gamma" });
    expect(page.marks.has("c")).toBe(true);
    expect(page.marks.has("a")).toBe(false);
    const whole = spaceDeckPage(read, { slides: [1, "nope"] });
    expect(whole.slides[0]?.elements[0]).toMatchObject({ text: long });
    expect(whole.marks.has("a")).toBe(true);
    expect(whole.missing).toEqual(["nope"]);
    const many = deckOf(
      ...Array.from({ length: 40 }, (_, at) => slide(`s${at}`, text(`e${at}`, "x".repeat(1_500)))),
    );
    const first = spaceDeckPage(readSpaceDeck(deckToYjsUpdate(many)));
    expect(first.pageCount).toBeGreaterThan(1);
    expect(JSON.stringify(first.slides).length).toBeLessThan(30_000);
  });

  it("says something is gone only where it shows that", () => {
    const words = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, at) => text(`e${from + at}`, "x".repeat(1_500)));
    const read = readSpaceDeck(
      deckToYjsUpdate(deckOf(slide("s1", text("a", "alpha")), slide("s2", ...words(0, 40)))),
    );
    const isGoneOn = (asked: Parameters<typeof spaceDeckPage>[1]) => {
      const { isGone, pageCount } = spaceDeckPage(read, asked);
      expect(pageCount > 1).toBe(asked?.slides?.[0] !== 1);
      return [isGone("was", "s1"), isGone("was", "s2"), isGone("was", undefined)];
    };
    expect(isGoneOn({ slides: [1] })).toEqual([true, false, false]);
    // The first page has all of s1, and only the start of s2.
    expect(isGoneOn({})).toEqual([true, false, false]);
    expect(isGoneOn({ page: 2 })).toEqual([false, false, false]);
    const { isGone } = spaceDeckPage(read, { slides: ["s9"] });
    expect([isGone("s9", undefined), isGone("was", "s9"), isGone("s8", undefined)]).toEqual([
      true,
      true,
      false,
    ]);
    expect(isGone("s1", undefined)).toBe(false);
    const small = spaceDeckPage(readSpaceDeck(deckToYjsUpdate(usual())));
    expect(small.isGone("was", undefined)).toBe(true);
    expect(small.slideOf.get("c")).toBe("s2");
  });
});

describe("what a run changed in a deck", () => {
  it("counts each slide once, and says what stood there", () => {
    const deck = deckDoc();
    const run = deck.run();
    run.agent([say("a", "one"), { op: "update_slide", slide: "s1", notes: "Say hi" }]);
    run.agent([say("a", "two"), { op: "delete_slide", slide: "s2" }, { op: "add_slide", id: "n" }]);
    const { summary, marks } = shownSpaceDeckChanges(run.changes());
    expect(summary).toEqual({
      kind: "slides",
      added: 1,
      changed: 1,
      moved: 0,
      removed: 1,
      renamed: false,
    });
    expect(marks).toEqual(
      expect.arrayContaining([
        { slideId: "s1", elementId: "a", kind: "changed", before: { text: "alpha" } },
        { slideId: "s1", elementId: null, kind: "changed", before: null },
        {
          slideId: "s2",
          elementId: null,
          kind: "removed",
          before: { title: "Title s2", text: "gamma" },
        },
      ]),
    );
  });

  it("is nothing where the run put it back itself", () => {
    const deck = deckDoc();
    const run = deck.run();
    const { ids } = run.agent([
      say("a", "one"),
      { op: "add_slide", id: "n" },
      { op: "move_slide", slide: "s1", after: "s3" },
    ]);
    run.agent([
      say("a", "alpha"),
      { op: "delete_slide", slide: ids["n"] },
      { op: "move_slide", slide: "s1", after: null },
    ]);
    expect(shownSpaceDeckChanges(run.changes())).toEqual({
      summary: { kind: "slides", added: 0, changed: 0, moved: 0, removed: 0, renamed: false },
      marks: [],
    });
  });
});

describe("undoing a run in a deck", () => {
  it("puts back all it did, in its place", () => {
    const deck = deckDoc();
    const before = deck.read();
    const run = deck.run();
    run.agent(
      [
        say("a", "one"),
        { op: "delete_element", element: "b" },
        { op: "delete_slide", slide: "s2" },
        { op: "add_slide", after: null, title: "New" },
      ],
      "Draft",
    );
    run.agent([
      { op: "move_slide", slide: "s3", after: null },
      { op: "update_element", element: "a", set: { x: 40, text: "two" } },
      { op: "update_slide", slide: "s1", title: null, background: { color: "#112233" } },
    ]);
    const back = run.takeBack().put();
    expect(back).toMatchObject({
      title: "Plan",
      renaming: "restored",
      kept: 0,
      gone: 0,
      removed: 1,
    });
    expect(deck.read()).toEqual(before);
  });

  it("keeps what someone else edited, names them, and reverts the rest", () => {
    const deck = deckDoc();
    const run = deck.run();
    run.agent([
      say("a", "one"),
      say("c", "three"),
      { op: "update_slide", slide: "s3", title: "New" },
    ]);
    const jonah = deck.edit(withWords("c", "three, and four"));
    const back = run.takeBack().put();
    expect(back).toMatchObject({ restored: 2, kept: 1, removed: 0, gone: 0 });
    expect(back.editors.map((each) => [...(each ?? [])])).toEqual([[jonah]]);
    expect(back.marks).toEqual([
      { slideId: "s2", elementId: "c", kind: "changed", before: { text: "gamma" } },
    ]);
    expect([deck.words("a"), deck.words("c")]).toEqual(["alpha", "three, and four"]);
    expect(deck.read().slides[2]?.title).toBe("Title s3");
  });

  it("reverts what the agent did beside someone's work on the same slide and object", () => {
    const deck = deckDoc();
    const run = deck.run();
    run.agent([say("a", "one")]);
    deck.edit((slides) =>
      withWords(
        "b",
        "Jonah's",
      )(slides).map((each) => ({
        ...each,
        elements: each.elements.map((element) =>
          element.id === "a" ? { ...element, x: 77 } : element,
        ),
      })),
    );
    expect(run.takeBack().put()).toMatchObject({ restored: 1, kept: 0 });
    expect([deck.words("a"), deck.words("b")]).toEqual(["alpha", "Jonah's"]);
    expect(deck.read().slides[0]?.elements[0]?.x).toBe(77);
  });

  it("keeps words someone put back as the agent had them", () => {
    const deck = deckDoc();
    const run = deck.run();
    run.agent([say("a", "one")]);
    deck.edit(withWords("a", "something else"));
    const jonah = deck.edit(withWords("a", "one"));
    const back = run.takeBack().put();
    expect(back).toMatchObject({ restored: 0, kept: 1 });
    expect([...(back.editors[0] ?? [])]).toContain(jonah);
    expect(deck.words("a")).toBe("one");
  });

  it("keeps what someone went back to between a run's own versions", () => {
    const deck = deckDoc();
    const run = deck.run();
    run.agent([say("a", "one")]);
    run.agent([say("a", "two")]);
    const jonah = deck.edit(withWords("a", "one"));
    const back = run.takeBack().put();
    expect(back).toMatchObject({ restored: 0, kept: 1 });
    expect(back.editors.map((each) => [...(each ?? [])])).toEqual([[jonah]]);
    expect(deck.words("a")).toBe("one");
  });

  it("goes back only to what someone wrote between two of its calls", () => {
    const deck = deckDoc();
    const run = deck.run();
    run.agent([say("a", "one")]);
    deck.edit(withWords("a", "Jonah's"));
    run.agent([say("a", "two")]);
    expect(run.takeBack().put()).toMatchObject({ restored: 1, kept: 0 });
    expect(deck.words("a")).toBe("Jonah's");
  });

  it("brings back a slide deleted after someone wrote on it, with their words", () => {
    const deck = deckDoc();
    const run = deck.run();
    run.agent([say("c", "three")]);
    deck.edit(withWords("c", "Jonah's"));
    deck.edit(withWords("c", "three"));
    run.agent([{ op: "delete_slide", slide: "s2" }]);
    expect(run.takeBack().put()).toMatchObject({ restored: 1, kept: 0 });
    expect(deck.ids()).toEqual(["s1", "s2", "s3"]);
    expect(deck.words("c")).toBe("three");
  });

  it("keeps a slide the agent added once someone worked on it, also if the agent went on", () => {
    const deck = deckDoc();
    const run = deck.run();
    const { ids } = run.agent([{ op: "add_slide", id: "n", elements: [text("t", "one")] }]);
    const own = ids["t"]!;
    const jonah = deck.edit((slides) =>
      slides.map((each) =>
        each.id === ids["n"]
          ? { ...each, elements: [...each.elements, text("j", "mine", 500)] }
          : each,
      ),
    );
    run.agent([say(own, "two")]);
    const back = run.takeBack().put();
    expect(back).toMatchObject({ restored: 0, removed: 0, kept: 1 });
    expect(back.editors.map((each) => [...(each ?? [])])).toEqual([[jonah]]);
    expect(back.marks).toEqual([
      { slideId: ids["n"], elementId: null, kind: "added", before: null },
    ]);
    expect([deck.words(own), deck.words("j")]).toEqual(["two", "mine"]);
  });

  it("brings back an added slide the agent deleted with someone's work on it", () => {
    const deck = deckDoc();
    const run = deck.run();
    const { ids } = run.agent([{ op: "add_slide", id: "n", elements: [text("t", "one")] }]);
    deck.edit((slides) =>
      slides.map((each) =>
        each.id === ids["n"]
          ? { ...each, elements: [...each.elements, text("j", "mine", 500)] }
          : each,
      ),
    );
    run.agent([{ op: "delete_slide", slide: ids["n"] }]);
    expect(shownSpaceDeckChanges(run.changes()).summary).toMatchObject({ removed: 1 });
    expect(run.takeBack().put()).toMatchObject({ restored: 1 });
    expect([deck.words(ids["t"]!), deck.words("j")]).toEqual(["one", "mine"]);
  });

  it("does not bring back what someone deleted, and blames nobody it does not know", () => {
    const deck = deckDoc();
    const run = deck.run();
    run.agent([say("c", "three"), say("a", "one")]);
    deck.edit((slides) => slides.filter(({ id }) => id !== "s2"));
    expect(run.takeBack().put()).toMatchObject({ restored: 1, kept: 0, gone: 1, marks: [] });
    expect(deck.ids()).toEqual(["s1", "s3"]);
  });

  it("does nothing where someone took it back by hand, also without a state vector", () => {
    for (const isForgotten of [false, true]) {
      const deck = deckDoc();
      const run = deck.run();
      run.agent([say("a", "one")]);
      deck.edit(withWords("a", "alpha"));
      const back = run.takeBack(isForgotten ? forgotten(run.calls) : run.calls);
      expect(back).toMatchObject({ restored: 0, removed: 0, kept: 0, gone: 0, change: null });
    }
  });

  it("puts moved slides back, but one someone moved since", () => {
    const deck = deckDoc(deckOf(slide("s1"), slide("s2"), slide("s3"), slide("s4"), slide("s5")));
    const run = deck.run();
    run.agent([
      { op: "move_slide", slide: "s5", after: null },
      { op: "move_slide", slide: "s1", after: "s4" },
    ]);
    expect(deck.ids()).toEqual(["s5", "s2", "s3", "s4", "s1"]);
    expect(shownSpaceDeckChanges(run.changes()).summary).toMatchObject({ moved: 2, changed: 0 });
    const jonah = deck.edit((slides) => {
      const moved = slides.pop()!;
      return [...slides.slice(0, 2), moved, ...slides.slice(2)];
    });
    const back = run.takeBack().put();
    expect(back).toMatchObject({ restored: 1, kept: 1 });
    expect(back.editors.map((each) => [...(each ?? [])])).toEqual([[jonah]]);
    expect(deck.ids()).toEqual(["s2", "s1", "s3", "s4", "s5"]);
  });

  it("counts a slide it puts back beside the one it changed places with", () => {
    for (const [ids, slideId, after] of [
      [["s1", "s2"], "s1", "s2"],
      [["s1", "s2"], "s2", null],
      [["s1", "s2", "s3", "s4"], "s2", "s3"],
      [["s1", "s2", "s3", "s4"], "s3", "s1"],
    ] as const) {
      const deck = deckDoc(deckOf(...ids.map((id) => slide(id))));
      const run = deck.run();
      run.agent([{ op: "move_slide", slide: slideId, after }]);
      expect(deck.ids()).not.toEqual(ids);
      expect(shownSpaceDeckChanges(run.changes()).summary).toMatchObject({ moved: 1 });
      expect(run.takeBack().put()).toMatchObject({ restored: 1, kept: 0 });
      expect(deck.ids()).toEqual(ids);
    }
    // Someone had put it back already.
    const deck = deckDoc(deckOf(slide("s1"), slide("s2")));
    const run = deck.run();
    run.agent([{ op: "move_slide", slide: "s1", after: "s2" }]);
    deck.edit((slides) => slides.toReversed());
    expect(run.takeBack()).toMatchObject({ restored: 0, change: null });
  });

  it("takes away the slide it added in place of the deck's only one", () => {
    for (const isAtOnce of [true, false]) {
      const deck = deckDoc(deckOf(slide("s1", text("a", "alpha"))));
      const run = deck.run();
      const remove = { op: "delete_slide", slide: "s1" };
      run.agent([{ op: "add_slide", id: "n" }, ...(isAtOnce ? [remove] : [])]);
      if (!isAtOnce) run.agent([remove]);
      expect(deck.ids()).not.toContain("s1");
      expect(run.takeBack().put()).toMatchObject({ restored: 1, removed: 1, kept: 0, editors: [] });
      expect(deck.ids()).toEqual(["s1"]);
      expect(deck.words("a")).toBe("alpha");
    }
  });

  it("brings back what someone put on a slide it added, where the agent deleted that later", () => {
    for (const isForgotten of [false, true]) {
      const deck = deckDoc();
      const run = deck.run();
      const { ids } = run.agent([
        { op: "add_slide", id: "n", elements: [text("t", "one"), text("u", "two", 500)] },
      ]);
      const jonah = deck.edit((slides) =>
        slides.map((each) =>
          each.id === ids["n"]
            ? { ...each, elements: [...each.elements, text("j", "mine")] }
            : each,
        ),
      );
      run.agent([say("j", "ours")]);
      run.agent([
        { op: "delete_element", element: "j" },
        { op: "delete_element", element: ids["u"] },
      ]);
      const back = run.takeBack(isForgotten ? forgotten(run.calls) : run.calls).put();
      expect(back).toMatchObject({ removed: 0, kept: 1 });
      expect(back.editors.map((each) => each && [...each])).toEqual([isForgotten ? null : [jonah]]);
      expect(back.marks).toMatchObject([{ slideId: ids["n"], elementId: null, kind: "added" }]);
      expect(deck.words("j")).toBe("mine");
      expect(deck.words(ids["t"]!)).toBe("one");
      expect(deck.words(ids["u"]!)).toBeUndefined();
    }
  });

  it.each([
    ["on a slide that is still there", false],
    ["with its slide", true],
  ])(
    "brings back what someone worked on that it added and deleted again, %s",
    (_where, isSlideDeleted) => {
      for (const isForgotten of [false, true]) {
        const deck = deckDoc();
        const run = deck.run();
        const { ids } = run.agent([
          { op: "add_slide", id: "n", elements: [text("t", "one"), text("u", "two", 500)] },
        ]);
        const jonah = deck.edit(withWords(ids["t"]!, "one, by Jonah"));
        run.agent([
          { op: "delete_element", element: ids["t"] },
          { op: "delete_element", element: ids["u"] },
        ]);
        if (isSlideDeleted) run.agent([{ op: "delete_slide", slide: ids["n"] }]);
        const back = run.takeBack(isForgotten ? forgotten(run.calls) : run.calls).put();
        expect(back).toMatchObject({ restored: 1, removed: 0, kept: isSlideDeleted ? 0 : 1 });
        const named = isForgotten ? null : [jonah];
        expect(back.editors.map((each) => each && [...each])).toEqual(
          isSlideDeleted ? [] : [named],
        );
        expect(deck.ids()).toContain(ids["n"]);
        expect(deck.words(ids["t"]!)).toBe("one, by Jonah");
        // Nobody else had touched that one.
        expect(deck.words(ids["u"]!)).toBeUndefined();
      }
    },
  );

  it("undoes two runs one after the other, whichever goes first", () => {
    for (const isLastFirst of [true, false]) {
      const deck = deckDoc();
      const before = deck.read();
      const [first, second] = [deck.run(), deck.run()];
      first.agent([say("a", "one"), { op: "delete_slide", slide: "s3" }]);
      second.agent([
        say("c", "three"),
        { op: "add_slide", after: "s1" },
        { op: "delete_element", element: "b" },
      ]);
      const [one, other] = isLastFirst ? [second, first] : [first, second];
      expect(one.takeBack().put()).toMatchObject({ kept: 0, gone: 0 });
      expect(other.takeBack().put()).toMatchObject({ kept: 0, gone: 0 });
      expect(deck.read()).toEqual(before);
    }
  });

  it("undoes a run over what a later one wrote and took back", () => {
    const deck = deckDoc();
    const [first, second] = [deck.run(), deck.run()];
    first.agent([say("a", "one")]);
    second.agent([say("a", "two")]);
    second.takeBack().put();
    expect(deck.words("a")).toBe("one");
    expect(first.takeBack().put()).toMatchObject({ restored: 1, kept: 0 });
    expect(deck.words("a")).toBe("alpha");
  });

  it("keeps a name someone gave back between the run's own", () => {
    const deck = deckDoc();
    const run = deck.run();
    run.agent([], "Draft");
    run.agent([], "Final");
    deck.state.title = "Draft";
    expect(run.takeBack()).toMatchObject({ title: "Draft", renaming: "kept" });
  });
});

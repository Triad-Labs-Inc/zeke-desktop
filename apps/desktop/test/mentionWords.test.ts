import { assert, describe, it } from "@effect/vitest";
import {
  broadcastToAsk,
  mentionCandidates,
  mentionLook,
  mentionNamesOf,
  mentionsKeyOf,
  mentionsTooMany,
  pendingEditMentionNames,
  pickedStillIn,
  picksAfterChange,
  plainExcerpt,
  toSentText,
  toTypedText,
  unsentMentionNames,
  withPickAt,
  writtenName,
} from "../src/renderer/lib/mentions.ts";
import { mentionClaimsOf, mentionsNothing } from "@zeke/shared/mentionClaims";

/** The window's rules of mentions (`lib/mentions.ts`), run directly. */

const ada = { userId: "u-ada", name: "Ada" };
const adaL = { userId: "u-adal", name: "Ada Lovelace" };
const grace = { userId: "u-grace", name: "Grace Hopper" };
const mary = { userId: "u-mary", name: "Mary Shelley" };

/** `count` people's tokens. */
const people = (count: number) =>
  Array.from({ length: count }, (_, index) => `<@u-${index}>`).join(" ");

describe("toSentText", () => {
  it("reads an italics _ as the edge of a picked name, but not a _ inside a word", () => {
    const ann = { userId: "u-ann", name: "Ann" };
    for (const typed of [
      "_@Ann_",
      "*_@Ann_*",
      "_*@Ann*_",
      "*@Ann*",
      "~@Ann~",
      "_@Ann_*x",
      "say _@Ann_ now",
    ]) {
      assert.include(toSentText(typed, [ann], false), "<@u-ann>", typed);
      assert.deepStrictEqual(pickedStillIn(typed, [ann]), [ann], typed);
    }
    assert.strictEqual(toSentText("foo_@Ann_bar", [ann], false), "foo_@Ann_bar");
    assert.strictEqual(toSentText("x_@Ann", [ann], false), "x_@Ann");
  });

  it("turns each picked name still written into its token, the longest first", () => {
    assert.strictEqual(
      toSentText("@Ada Lovelace and @Ada, hi", [ada, adaL], false),
      "<@u-adal> and <@u-ada>, hi",
    );
    // Not when a letter follows, or comes before the @ (an address).
    assert.strictEqual(toSentText("@Adams ada@Ada x", [ada], false), "@Adams ada@Ada x");
    // A name typed by hand stays plain.
    assert.strictEqual(toSentText("@Grace Hopper", [ada], false), "@Grace Hopper");
  });

  it("turns @channel and @here into tokens in a channel only", () => {
    assert.strictEqual(toSentText("@channel and @here!", [], true), "<!channel> and <!here>!");
    assert.strictEqual(toSentText("@channel and @here!", [], false), "@channel and @here!");
    assert.strictEqual(toSentText("@channels @hereby", [], true), "@channels @hereby");
  });

  it("makes no token in code or after a backslash, where it would not count", () => {
    assert.strictEqual(toSentText("`@here` and @here", [], true), "`@here` and <!here>");
    assert.strictEqual(
      toSentText("```\n@channel @Ada\n```", [ada], true),
      "```\n@channel @Ada\n```",
    );
    assert.strictEqual(toSentText("\\@channel \\@Ada", [ada], true), "\\@channel \\@Ada");
    assert.strictEqual(toSentText("``a @Ada b`` @Ada", [ada], true), "``a @Ada b`` <@u-ada>");
  });

  it("never lets a name put a token that counts in the text, picked or edited", () => {
    const eve = { userId: "u-eve", name: "Eve <!channel> <@u-grace> @here" };
    const written = writtenName(eve.name);
    assert.strictEqual(written, "Eve \\<!channel> \\<\\@u-grace> \\@here");
    const picked = [{ userId: eve.userId, name: written }];
    assert.strictEqual(toSentText(`Hi @${written} `, picked, true), "Hi <@u-eve> ");
    // Edited so it no longer is the picked name: nothing in it counts.
    const edited = toSentText(`Hi @${written.slice(0, -1)} `, picked, true);
    assert.isTrue(mentionsNothing(mentionClaimsOf(edited)), edited);
  });

  it("says when a text names more people than a message may mention", () => {
    assert.isFalse(mentionsTooMany(people(50)));
    assert.isTrue(mentionsTooMany(people(51)));
    // The same person twice counts once.
    assert.isFalse(mentionsTooMany(`${people(50)} <@u-0>`));
  });

  it("keeps only the picked names still written", () => {
    assert.deepStrictEqual(pickedStillIn("hi @Ada Lovelace", [ada, adaL, grace]), [ada, adaL]);
    assert.deepStrictEqual(pickedStillIn("hi", [ada]), []);
  });
});

describe("toTypedText", () => {
  const names = new Map([
    [adaL.userId, adaL.name],
    [grace.userId, grace.name],
    ["u-odd", "<@x> \\me"],
  ]);

  it("shows names for the tokens, remembers them as picked, and gives the same text back", () => {
    const sent = "*Hi* <@u-adal>, ask <@u-grace> and <!here>\n> <@u-odd> too";
    const typed = toTypedText(sent, names, true);
    assert.strictEqual(
      typed.text,
      "*Hi* @Ada Lovelace, ask @Grace Hopper and @here\n> @\\<\\@x> \\\\me too",
    );
    assert.deepStrictEqual(
      typed.picked.map((person) => person.userId),
      [adaL.userId, grace.userId, "u-odd"],
    );
    assert.strictEqual(toSentText(typed.text, typed.picked, true), sent);
  });

  it("keeps a token as written where its words would not turn back into it", () => {
    // Someone not at hand, a token joined to a word, a broadcast in a
    // conversation, and a token in code, which is no mention.
    const sent = "<@u-gone> x<@u-grace> <!channel> `<@u-adal>`";
    const typed = toTypedText(sent, names, false);
    assert.strictEqual(typed.text, sent);
    assert.deepStrictEqual(typed.picked, []);
    assert.strictEqual(toSentText(typed.text, typed.picked, false), sent);
  });
});

/** The user ids of `picked`, in order. */
const ids = (picked: ReadonlyArray<{ readonly userId: string }>) =>
  picked.map((person) => person.userId);

/** The draft after the text changed to `next`, the caret at `caret`, as the box keeps it. */
const change = (
  from: {
    readonly text: string;
    readonly picked: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
  },
  next: string,
  caret: number,
) => ({
  text: next,
  picked: pickedStillIn(next, picksAfterChange(from.text, next, from.picked, caret)),
});

describe("two people of the same name", () => {
  const sam1 = { userId: "u-sam1", name: "Sam" };
  const sam2 = { userId: "u-sam2", name: "Sam" };
  const names = new Map([
    [sam1.userId, sam1.name],
    [sam2.userId, sam2.name],
  ]);

  it("each keep their own mention through an edit, changed or not", () => {
    const sent = "Hi <@u-sam2> and <@u-sam1>, and <@u-sam2> again";
    const typed = toTypedText(sent, names, false);
    assert.strictEqual(typed.text, "Hi @Sam and @Sam, and @Sam again");
    // One pick per name written, in the text's order.
    assert.deepStrictEqual(ids(typed.picked), ["u-sam2", "u-sam1", "u-sam2"]);
    assert.strictEqual(toSentText(typed.text, typed.picked, false), sent);
    const changed = `${typed.text}!`;
    const picked = pickedStillIn(changed, picksAfterChange(typed.text, changed, typed.picked));
    assert.strictEqual(toSentText(changed, picked, false), `${sent}!`);
  });

  it("lose only the one a letter is typed against, never the other's", () => {
    const typed = toTypedText("<@u-sam1> <@u-sam2>", names, false);
    // "x" right after the first name: it is no name any more, and the
    // second stays the second Sam.
    const glued = "@Samx @Sam";
    const afterGlue = pickedStillIn(glued, picksAfterChange(typed.text, glued, typed.picked, 5));
    assert.strictEqual(toSentText(glued, afterGlue, false), "@Samx <@u-sam2>");
    // Text typed before the first, one key at a time ("H" lands against
    // it): the first Sam's mention goes, the second's stays its own.
    const keyed = "H@Sam @Sam";
    const afterKey = pickedStillIn(keyed, picksAfterChange(typed.text, keyed, typed.picked, 1));
    assert.strictEqual(toSentText(keyed, afterKey, false), "H@Sam <@u-sam2>");
  });

  it("keep their own when the first is taken out, or text goes between them", () => {
    const typed = toTypedText("<@u-sam1> <@u-sam2>", names, false);
    // The first "@Sam " deleted, the caret left at the start: the one left
    // is still the second Sam. The second deleted: the first.
    const shorter = "@Sam";
    const left = pickedStillIn(shorter, picksAfterChange(typed.text, shorter, typed.picked, 0));
    assert.deepStrictEqual(ids(left), ["u-sam2"]);
    assert.strictEqual(toSentText(shorter, left, false), "<@u-sam2>");
    const right = pickedStillIn(shorter, picksAfterChange(typed.text, shorter, typed.picked, 4));
    assert.deepStrictEqual(ids(right), ["u-sam1"]);
    // Words typed between them take nobody away.
    const between = "@Sam and @Sam";
    const kept = picksAfterChange(typed.text, between, typed.picked, 8);
    assert.deepStrictEqual(ids(kept), ["u-sam1", "u-sam2"]);
    assert.strictEqual(toSentText(between, kept, false), "<@u-sam1> and <@u-sam2>");
  });

  it("go in the order the picker writes them, wherever it writes", () => {
    // Sam 2 picked first; then Sam 1 picked before it, at the start.
    let picked = withPickAt("", 0, [], sam2);
    let text = "@Sam ";
    picked = withPickAt(`@${text}`, 0, picked, sam1);
    text = `@Sam ${text}`;
    assert.deepStrictEqual(ids(picked), ["u-sam1", "u-sam2"]);
    assert.strictEqual(
      toSentText(text, pickedStillIn(text, picked), false),
      "<@u-sam1> <@u-sam2> ",
    );
    // A third, after both.
    picked = withPickAt(`${text}@`, text.length, picked, sam1);
    assert.deepStrictEqual(ids(picked), ["u-sam1", "u-sam2", "u-sam1"]);
  });

  it("give a name in code or after a backslash nobody, so it takes no one's place", () => {
    const sent = "`@Sam` \\@Sam <@u-sam1> <@u-sam2>";
    const typed = toTypedText(sent, names, false);
    assert.strictEqual(typed.text, "`@Sam` \\@Sam @Sam @Sam");
    assert.deepStrictEqual(ids(typed.picked), ["u-sam1", "u-sam2"]);
    assert.strictEqual(toSentText(typed.text, typed.picked, false), sent);
    const changed = `${typed.text}!`;
    const picked = pickedStillIn(changed, picksAfterChange(typed.text, changed, typed.picked));
    assert.deepStrictEqual(ids(picked), ["u-sam1", "u-sam2"]);
    assert.strictEqual(toSentText(changed, picked, false), `${sent}!`);
    // Taking the name in code away takes nobody away.
    const shorter = typed.text.slice("`@Sam` ".length);
    const left = pickedStillIn(shorter, picksAfterChange(typed.text, shorter, typed.picked, 0));
    assert.deepStrictEqual(ids(left), ["u-sam1", "u-sam2"]);
  });

  it("are ordered among the names that count when the picker writes one", () => {
    // Sam 2 picked after a name in code; then Sam 1 picked between them.
    let text = "`@Sam` @Sam ";
    let picked = withPickAt("`@Sam` @", "`@Sam` ".length, [], sam2);
    picked = withPickAt(`\`@Sam\` @${text.slice(7)}`, "`@Sam` ".length, picked, sam1);
    text = "`@Sam` @Sam @Sam ";
    assert.deepStrictEqual(ids(picked), ["u-sam1", "u-sam2"]);
    assert.strictEqual(
      toSentText(text, pickedStillIn(text, picked), false),
      "`@Sam` <@u-sam1> <@u-sam2> ",
    );
  });

  it("keep the pick of a name that stops counting for a moment, so it comes back", () => {
    const typed = toTypedText("<@u-sam1> hi <@u-sam2>", names, false);
    assert.strictEqual(typed.text, "@Sam hi @Sam");
    for (const [stopped, caret, back] of [
      // A backslash typed before the first, then Backspace.
      ["\\@Sam hi @Sam", 1, 0],
      // A backtick pair typed around the first, then taken away.
      ["`@Sam` hi @Sam", 6, 0],
    ] as const) {
      // While it does not count, the first sends no token and the second
      // keeps its own person.
      const escaped = change(typed, stopped, caret);
      assert.deepStrictEqual(ids(escaped.picked), ["u-sam1", "u-sam2"]);
      assert.strictEqual(
        toSentText(escaped.text, escaped.picked, false),
        stopped.replace("hi @Sam", "hi <@u-sam2>"),
      );
      const restored = change(escaped, typed.text, back);
      assert.deepStrictEqual(ids(restored.picked), ["u-sam1", "u-sam2"]);
      assert.strictEqual(
        toSentText(restored.text, restored.picked, false),
        "<@u-sam1> hi <@u-sam2>",
      );
    }
    // The backtick pair typed one at a time, and taken away one at a time.
    let state = change(typed, "`@Sam hi @Sam", 1);
    state = change(state, "`@Sam` hi @Sam", 6);
    state = change(state, "@Sam` hi @Sam", 0);
    state = change(state, "@Sam hi @Sam", 4);
    assert.strictEqual(toSentText(state.text, state.picked, false), "<@u-sam1> hi <@u-sam2>");
    // A name deleted still takes its own pick, counting or not.
    const deleted = change(change(typed, "\\@Sam hi @Sam", 1), "\\ hi @Sam", 1);
    assert.deepStrictEqual(ids(deleted.picked), ["u-sam2"]);
  });

  it("are ordered among every name written when each has its pick, counting or not", () => {
    // Sam 1's name escaped for now; Sam 2 picked after it, then before it.
    const after = withPickAt("\\@Sam hi @", "\\@Sam hi ".length, [sam1], sam2);
    assert.deepStrictEqual(ids(after), ["u-sam1", "u-sam2"]);
    assert.strictEqual(toSentText("\\@Sam hi @Sam", after, false), "\\@Sam hi <@u-sam2>");
    assert.strictEqual(toSentText("@Sam hi @Sam", after, false), "<@u-sam1> hi <@u-sam2>");
    const first = withPickAt("@ hi \\@Sam", 0, [sam1], sam2);
    assert.deepStrictEqual(ids(first), ["u-sam2", "u-sam1"]);
    assert.strictEqual(toSentText("@Sam hi @Sam", first, false), "<@u-sam2> hi <@u-sam1>");
  });

  it("a name written more often than picked is the last one picked", () => {
    assert.strictEqual(
      toSentText("@Sam @Sam @Sam", [sam1, sam2], false),
      "<@u-sam1> <@u-sam2> <@u-sam2>",
    );
    assert.deepStrictEqual(ids(pickedStillIn("@Sam", [sam1, sam2])), ["u-sam1"]);
  });
});

/** How `@here` shows to Ada in a message that counts as a mention of her. */
const hereOf = (named: ReadonlyArray<typeof ada>, channel: boolean) =>
  mentionLook(
    { kind: "here" },
    mentionNamesOf(mentionsKeyOf({ people: named, channel, here: true }), ada.userId, true),
  ).chip;

describe("mentionLook", () => {
  const names = mentionNamesOf(
    mentionsKeyOf({ people: [ada, grace], channel: true, here: false }),
    ada.userId,
    false,
  );

  it("shows a person by name, the solid chip when it is the reader, and @unknown otherwise", () => {
    assert.deepStrictEqual(mentionLook({ kind: "person", userId: ada.userId }, names), {
      text: "@Ada",
      chip: "you",
    });
    assert.deepStrictEqual(mentionLook({ kind: "person", userId: grace.userId }, names), {
      text: "@Grace Hopper",
      chip: "other",
    });
    assert.deepStrictEqual(mentionLook({ kind: "person", userId: "u-gone" }, names), {
      text: "@unknown",
      chip: "other",
    });
  });

  it("shows someone only in Slack by their Slack name on the neutral chip, also in an edit's names", () => {
    const jonah = { userId: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", name: "Jonah Park" };
    const key = mentionsKeyOf({
      people: [grace, { ...jonah, slack: true }],
      channel: false,
      here: false,
    });
    const slack = mentionNamesOf(key, ada.userId, false);
    assert.deepStrictEqual(mentionLook({ kind: "person", userId: jonah.userId }, slack), {
      text: "@Jonah Park",
      chip: "slack",
    });
    assert.strictEqual(mentionLook({ kind: "person", userId: grace.userId }, slack).chip, "other");
    const editing = pendingEditMentionNames([ada], true, key, ada.userId);
    assert.strictEqual(
      mentionLook({ kind: "person", userId: jonah.userId }, editing).chip,
      "slack",
    );
    // Without `slack` (a server from before it), a person like any other.
    const plain = mentionNamesOf(
      mentionsKeyOf({ people: [jonah], channel: false, here: false }),
      ada.userId,
      false,
    );
    assert.strictEqual(mentionLook({ kind: "person", userId: jonah.userId }, plain).chip, "other");
  });

  it("shows the broadcasts as chips where they counted, solid when they reached the reader", () => {
    assert.deepStrictEqual(mentionLook({ kind: "channel" }, names), {
      text: "@channel",
      chip: "other",
    });
    const reached = mentionNamesOf(
      mentionsKeyOf({ people: [], channel: true, here: false }),
      ada.userId,
      true,
    );
    assert.deepStrictEqual(mentionLook({ kind: "channel" }, reached), {
      text: "@channel",
      chip: "you",
    });
    // @here is solid only when nothing else could have mentioned the reader.
    assert.strictEqual(hereOf([grace], false), "you");
    assert.strictEqual(hereOf([ada], false), "other");
    assert.strictEqual(hereOf([], true), "other");
    assert.deepStrictEqual(mentionLook({ kind: "here" }, names), {
      text: "@here",
      chip: null,
    });
    assert.isNull(mentionsKeyOf(null));
    // An unsent message counts them in a channel, as the server will, and
    // never as reaching the reader, its author.
    const unsent = unsentMentionNames(
      [grace, { userId: "sp-nadia", name: "Nadia Rivera", slack: true }],
      true,
      ada.userId,
    );
    assert.strictEqual(mentionLook({ kind: "here" }, unsent).chip, "other");
    assert.deepStrictEqual(mentionLook({ kind: "person", userId: "sp-nadia" }, unsent), {
      text: "@Nadia Rivera",
      chip: "slack",
    });
    assert.isNull(mentionLook({ kind: "here" }, unsentMentionNames([], false, "x")).chip);
  });
});

describe("plainExcerpt", () => {
  it("writes tokens as names at hand, and drops a token cut by the excerpt", () => {
    assert.strictEqual(
      plainExcerpt("Hi <@u-grace> and <@u-x> <!here>", [grace]),
      "Hi @Grace Hopper and @unknown @here",
    );
    assert.strictEqual(plainExcerpt("Ask <@u-gr…", [grace]), "Ask…");
  });
});

describe("mentionCandidates", () => {
  const input = {
    readerId: ada.userId,
    isGuest: false,
    workspaceMembers: [ada, grace, mary, adaL],
    messageable: [grace],
    channelPeople: [grace, ada],
  };

  it("lists the channel's people first, then the others, by name, without the reader", () => {
    assert.deepStrictEqual(mentionCandidates(input), [
      { ...grace, inChannel: true },
      { ...adaL, inChannel: false },
      { ...mary, inChannel: false },
    ]);
  });

  it("marks nobody while the channel's people are not loaded", () => {
    assert.isTrue(
      mentionCandidates({ ...input, channelPeople: undefined }).every((person) => person.inChannel),
    );
  });

  it("offers a guest only the people they already see", () => {
    assert.deepStrictEqual(mentionCandidates({ ...input, isGuest: true, channelPeople: [ada] }), [
      { ...grace, inChannel: false },
    ]);
  });

  it("includes Slack-only people in channel and workspace groups, deduplicates, and enforces guest isolation", () => {
    const nadia = {
      id: "sp-nadia",
      name: "Nadia Rivera",
      external: true,
      company: "Example Partner",
      inChannel: true,
      hasPicture: true,
    };
    const jonah = {
      id: "sp-jonah",
      name: "Jonah Park",
      external: false,
      company: null,
      inChannel: false,
    };
    const dupGrace = {
      id: grace.userId,
      name: "Grace Duplicate",
      external: false,
      company: null,
      inChannel: true,
    };
    assert.deepStrictEqual(
      mentionCandidates({ ...input, slackPeople: [nadia, jonah, dupGrace, nadia] }),
      [
        { ...grace, inChannel: true },
        {
          userId: "sp-nadia",
          name: "Nadia Rivera",
          inChannel: true,
          slack: true,
          company: "Example Partner",
          hasPicture: true,
        },
        { ...adaL, inChannel: false },
        {
          userId: "sp-jonah",
          name: "Jonah Park",
          inChannel: false,
          slack: true,
          company: null,
          hasPicture: false,
        },
        { ...mary, inChannel: false },
      ],
    );
    // Guests only see channel Slack-only participants, never workspace-wide Slack-only people.
    assert.deepStrictEqual(
      mentionCandidates({
        ...input,
        isGuest: true,
        channelPeople: [ada],
        slackPeople: [nadia, jonah],
      }),
      [
        {
          userId: "sp-nadia",
          name: "Nadia Rivera",
          inChannel: true,
          slack: true,
          company: "Example Partner",
          hasPicture: true,
        },
        { ...grace, inChannel: false },
      ],
    );
  });
});

describe("broadcastToAsk", () => {
  it("asks for a broadcast in a channel of six or more, never for a plain reply", () => {
    const base = { sentText: "<!channel> hi", peopleInChannel: 6, isPlainReply: false };
    assert.strictEqual(broadcastToAsk(base), "channel");
    assert.strictEqual(broadcastToAsk({ ...base, sentText: "<!here>" }), "here");
    assert.isUndefined(broadcastToAsk({ ...base, peopleInChannel: 5 }));
    assert.isUndefined(broadcastToAsk({ ...base, isPlainReply: true }));
    assert.isUndefined(broadcastToAsk({ ...base, sentText: "@channel" }));
  });

  it("asks an edit only for a broadcast its saved text did not count", () => {
    const base = { sentText: "<!channel> hi", peopleInChannel: 6, isPlainReply: false };
    assert.strictEqual(broadcastToAsk({ ...base, savedText: "hi" }), "channel");
    assert.strictEqual(broadcastToAsk({ ...base, savedText: "<!here> hi" }), "channel");
    assert.isUndefined(broadcastToAsk({ ...base, savedText: "<!channel> hello" }));
    assert.isUndefined(broadcastToAsk({ ...base, sentText: "<!here>", savedText: "<!channel>" }));
    assert.isUndefined(broadcastToAsk({ ...base, sentText: "<!here>", savedText: "<!here> a" }));
    // Saved in code, it counted nothing: saving it as a mention asks.
    assert.strictEqual(broadcastToAsk({ ...base, savedText: "`<!channel>` hi" }), "channel");
  });
});

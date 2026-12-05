import { assert, describe, it } from "@effect/vitest";
import { maxCustomEmoji } from "@zeke/shared/customEmojiNames";
import { planSlackEmojiImport } from "../src/slack/slackEmojiPlan.ts";

/** What an import of Slack's emoji adds, leaves out and attaches (`slackEmojiPlan.ts`). */

const host = "https://emoji.slack-edge.com/T0000TEST1";
const isAllowedAddress = (address: string) => address.startsWith("https://emoji.slack-edge.com/");

describe("planning an import of Slack's emoji", () => {
  it("adds new emoji in name order, with their aliases as other names", () => {
    const plan = planSlackEmojiImport({
      entries: [
        { name: "shipit", value: `${host}/shipit/1.png` },
        { name: "ship_it", value: "alias:shipit" },
        { name: "lgtm", value: `${host}/lgtm/1.png` },
        { name: "looks-good", value: "alias:lgtm" },
        { name: "thumbs", value: "alias:thumbsup" },
      ],
      existing: new Map(),
      removedSlackNames: new Set(),
      count: 0,
      isAllowedAddress,
    });
    assert.deepStrictEqual(plan.items, [
      { name: "lgtm", url: `${host}/lgtm/1.png`, aliases: ["looks-good"] },
      { name: "shipit", url: `${host}/shipit/1.png`, aliases: ["ship_it"] },
    ]);
    // An alias of a standard emoji is no emoji of its own: neither added nor counted.
    assert.deepStrictEqual(plan.skipped, []);
  });

  it("keeps the workspace's own emoji on a clash, and skips what it already imported", () => {
    const plan = planSlackEmojiImport({
      entries: [
        { name: "fern", value: `${host}/fern/1.png` },
        { name: "yesyes", value: `${host}/yesyes/1.gif` },
        { name: "yes-yes", value: "alias:yesyes" },
        { name: "new-one", value: `${host}/new-one/1.png` },
      ],
      existing: new Map([
        ["fern", { emojiId: "e-fern", slack: false }],
        ["yesyes", { emojiId: "e-yes", slack: true }],
      ]),
      removedSlackNames: new Set(),
      count: 2,
      isAllowedAddress,
    });
    assert.deepStrictEqual(
      plan.items.map((item) => item.name),
      ["new-one"],
    );
    assert.deepStrictEqual(plan.skipped, [{ name: "fern", reason: "clash" }]);
    // Slack's new alias of an emoji imported before becomes its other name.
    assert.deepStrictEqual(plan.aliasesOfExisting, [{ emojiId: "e-yes", name: "yes-yes" }]);
  });

  it("leaves out names Zeke does not take, addresses off Slack's host and what passes the cap", () => {
    const plan = planSlackEmojiImport({
      entries: [
        { name: "Shouting", value: `${host}/a.png` },
        { name: "smile", value: `${host}/b.png` },
        { name: "a".repeat(31), value: `${host}/c.png` },
        { name: "elsewhere", value: "https://example.com/d.png" },
        { name: "plain-http", value: "http://emoji.slack-edge.com/e.png" },
        { name: "first", value: `${host}/f.png` },
        { name: "second", value: `${host}/g.png` },
      ],
      existing: new Map(),
      removedSlackNames: new Set(),
      count: maxCustomEmoji - 1,
      isAllowedAddress,
    });
    assert.deepStrictEqual(
      plan.items.map((item) => item.name),
      ["first"],
    );
    assert.sameDeepMembers(
      [...plan.skipped],
      [
        { name: "Shouting", reason: "name" },
        { name: "smile", reason: "name" },
        { name: "a".repeat(31), reason: "name" },
        { name: "elsewhere", reason: "unsupported" },
        { name: "plain-http", reason: "unsupported" },
        { name: "second", reason: "limit" },
      ],
    );
  });

  it("leaves out an emoji an owner or admin removed after an import, and its aliases", () => {
    const plan = planSlackEmojiImport({
      entries: [
        { name: "shipit", value: `${host}/shipit/1.png` },
        { name: "ship_it", value: "alias:shipit" },
        { name: "yesyes", value: `${host}/yesyes/1.gif` },
        { name: "newbie", value: `${host}/newbie/1.png` },
        { name: "new-alias", value: "alias:yesyes" },
      ],
      existing: new Map([["yesyes", { emojiId: "e-yes", slack: true }]]),
      // shipit and ship_it came in before; an admin removed shipit.
      removedSlackNames: new Set(["shipit", "ship_it"]),
      count: 1,
      isAllowedAddress,
    });
    assert.deepStrictEqual(
      plan.items.map((item) => item.name),
      ["newbie"],
    );
    assert.deepStrictEqual(plan.skipped, []);
    assert.deepStrictEqual(plan.aliasesOfExisting, [{ emojiId: "e-yes", name: "new-alias" }]);
  });
});

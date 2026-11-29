import { assert, describe, it } from "@effect/vitest";
import type { UnreadView } from "@zeke/shared";
import { channelToken, hereToken, personToken } from "@zeke/shared/mentionTokens";
import {
  badgeCount,
  badgeText,
  bodyMaxLength,
  channelsToAsk,
  defaultNotifyRule,
  escapedForMarkup,
  isNoted,
  notedChannels,
  notedPerChannel,
  noPlacesLoads,
  notificationContent,
  type NotifyFacts,
  notifyDecision,
  type NotifyPlace,
  placesLoadGapMillis,
  plainName,
  withNoted,
} from "../src/main/notifications/notificationRules.ts";
import {
  emptyUnread,
  watchedChannel,
  withChannelOnScreen,
  withFocus,
  withPageShown,
} from "../src/main/unread/unreadLists.ts";

/** The rules of desktop notifications and of the Dock's badge, run directly. */

const ada = "ada";
const grace = "grace";
const design: NotifyPlace = { kind: "channel", name: "design" };
const direct: NotifyPlace = { kind: "conversation", isNotes: false };
const notes: NotifyPlace = { kind: "conversation", isNotes: true };
const noMention = undefined;
const namesAda = { userIds: [ada], channel: false, here: false };
const saysChannel = { userIds: [], channel: true, here: false };
const saysHere = { userIds: [], channel: false, here: true };
const namesSomeoneElse = { userIds: ["linus"], channel: false, here: false };
const readMessage = (mentionsReader: boolean) => ({
  authorUserId: grace,
  isHistoryLine: false,
  mentionsReader,
});

/** Grace's live notice to Ada, nothing looked up yet. */
const facts = (overrides: Partial<NotifyFacts> = {}): NotifyFacts => ({
  ownUserId: ada,
  authorUserId: grace,
  mentions: noMention,
  watched: false,
  ...overrides,
});

const decide = (overrides: Partial<NotifyFacts>) =>
  notifyDecision(defaultNotifyRule, facts(overrides));

describe("Whether a message notifies", () => {
  it("never for the person's own message, or a notice that does not say who wrote it", () => {
    assert.strictEqual(decide({ authorUserId: ada, place: direct }), "no");
    assert.strictEqual(decide({ authorUserId: undefined, place: direct }), "no");
    // A deleted account counts as someone else.
    assert.strictEqual(decide({ authorUserId: null, place: direct }), "read-it");
  });

  it("never for the channel the person is looking at", () => {
    assert.strictEqual(decide({ watched: true, place: direct }), "no");
    assert.strictEqual(decide({ watched: true, mentions: namesAda, place: design }), "no");
  });

  it("asks for the place first, before any request", () => {
    assert.strictEqual(decide({}), "find-place");
    assert.strictEqual(decide({ mentions: namesAda }), "find-place");
  });

  it("a direct message notifies once read; the person's notes never do", () => {
    assert.strictEqual(decide({ place: direct }), "read-it");
    assert.strictEqual(decide({ place: direct, message: readMessage(false) }), "notify");
    assert.strictEqual(decide({ place: notes }), "no");
    assert.strictEqual(decide({ place: notes, message: readMessage(false) }), "no");
  });

  it("a history line or the person's own message, once read, never notifies", () => {
    assert.strictEqual(
      decide({ place: direct, message: { ...readMessage(false), isHistoryLine: true } }),
      "no",
    );
    assert.strictEqual(
      decide({ place: direct, message: { ...readMessage(true), authorUserId: ada } }),
      "no",
    );
  });

  it("in a channel, only a notice whose mentions may concern the person is read", () => {
    assert.strictEqual(decide({ place: design }), "no");
    assert.strictEqual(decide({ place: design, mentions: namesSomeoneElse }), "no");
    assert.strictEqual(decide({ place: design, mentions: namesAda }), "read-it");
    assert.strictEqual(decide({ place: design, mentions: saysChannel }), "read-it");
    assert.strictEqual(decide({ place: design, mentions: saysHere }), "read-it");
  });

  it("in a channel, the server's mentionsReader decides: a mention, @channel, @here with a row", () => {
    for (const mentions of [namesAda, saysChannel, saysHere]) {
      assert.strictEqual(decide({ place: design, mentions, message: readMessage(true) }), "notify");
    }
  });

  it("@here without a row for the person (they were not online) never notifies", () => {
    assert.strictEqual(
      decide({ place: design, mentions: saysHere, message: readMessage(false) }),
      "no",
    );
  });

  it("a plain reply follows the same rules: a direct one notifies, a channel's only as a mention", () => {
    // The notice of a plain reply says `inMainList: false`, which the
    // decision does not weigh: a reply to the person is still to them.
    assert.strictEqual(decide({ place: direct, message: readMessage(false) }), "notify");
    assert.strictEqual(
      decide({ place: design, mentions: namesAda, message: readMessage(true) }),
      "notify",
    );
    assert.strictEqual(decide({ place: design, mentions: noMention }), "no");
  });
});

describe("The channel the person is looking at", () => {
  const general = { accountId: ada, workspaceId: "engine", channelId: "general" };
  const onScreen = withPageShown(withChannelOnScreen(emptyUnread, general), true);

  it("is the channel on screen only while its page is shown and the window has focus", () => {
    assert.deepStrictEqual(watchedChannel(withFocus(onScreen, true)), general);
    assert.isUndefined(watchedChannel(onScreen));
    assert.isUndefined(watchedChannel(withPageShown(withFocus(onScreen, true), false)));
    assert.isUndefined(watchedChannel(withChannelOnScreen(withFocus(onScreen, true), undefined)));
  });
});

describe("Messages already decided", () => {
  const general = { accountId: ada, workspaceId: "engine", channelId: "general" };
  const plans = { accountId: ada, workspaceId: "engine", channelId: "plans" };

  it("are remembered per channel by sequence", () => {
    const noted = withNoted(new Map(), general, 4);
    assert.isTrue(isNoted(noted, general, 4));
    assert.isFalse(isNoted(noted, general, 5));
    assert.isFalse(isNoted(noted, plans, 4));
    assert.isFalse(isNoted(noted, { ...general, accountId: grace }, 4));
  });

  it("are bounded, per channel and in channels", () => {
    let noted = withNoted(new Map(), general, 1);
    for (let sequence = 2; sequence <= notedPerChannel + 1; sequence += 1) {
      noted = withNoted(noted, general, sequence);
    }
    assert.isFalse(isNoted(noted, general, 1));
    assert.isTrue(isNoted(noted, general, notedPerChannel + 1));
    for (let index = 0; index < notedChannels; index += 1) {
      noted = withNoted(noted, { ...plans, channelId: `channel-${index}` }, 1);
    }
    assert.strictEqual(noted.size, notedChannels);
    assert.isFalse(isNoted(noted, general, notedPerChannel + 1));
  });
});

describe("What a notification says", () => {
  it("names the sender in the channel, the workspace, and the text with mentions as names", () => {
    assert.deepStrictEqual(
      notificationContent({
        place: design,
        workspaceName: "Analytical Engine",
        authorName: "Grace",
        text: `${personToken(ada)} and ${channelToken} and ${hereToken}, look`,
        mentions: { people: [{ userId: ada, name: "Ada" }], channel: true, here: true },
      }),
      {
        title: "Grace in # design",
        subtitle: "Analytical Engine",
        body: "@Ada and @channel and @here, look",
      },
    );
  });

  it("names only the sender for a direct message, and someone gone as such", () => {
    const content = notificationContent({
      place: direct,
      workspaceName: "Compilers",
      authorName: null,
      text: `Hello ${personToken("gone")}`,
      mentions: null,
    });
    assert.strictEqual(content.title, "Deleted account");
    assert.strictEqual(content.body, "Hello @unknown");
  });

  it("cuts a long text with an ellipsis, never inside a character", () => {
    const body = notificationContent({
      place: direct,
      workspaceName: "Compilers",
      authorName: "Grace",
      text: "😀".repeat(bodyMaxLength + 10),
      mentions: null,
    }).body;
    assert.strictEqual(Array.from(body).length, bodyMaxLength);
    assert.isTrue(body.endsWith("😀…"));
  });
});

describe("The Dock's badge", () => {
  const view: UnreadView = {
    _tag: "UnreadView",
    workspaces: [
      {
        accountId: ada,
        workspaceId: "engine",
        channels: [
          { channelId: "design", unreadCount: 7, mentionCount: 2 },
          { channelId: "grace", unreadCount: 3, mentionCount: 1 },
        ],
      },
      {
        accountId: ada,
        workspaceId: "compilers",
        channels: [{ channelId: "unknown", unreadCount: 4, mentionCount: 4 }],
      },
    ],
    newLine: null,
  };
  const places: Record<string, NotifyPlace> = { design, grace: direct };

  it("counts a direct message's unread count and a channel's mentions, and lists what it lacks", () => {
    assert.deepStrictEqual(
      badgeCount(view, (key) => places[key.channelId]),
      { count: 3 + 2, unknown: [{ accountId: ada, workspaceId: "compilers" }] },
    );
  });

  it("says nothing at 0 and 99+ past 99", () => {
    assert.strictEqual(badgeText(0), "");
    assert.strictEqual(badgeText(5), "5");
    assert.strictEqual(badgeText(140), "99+");
  });
});

describe("Names in a title", () => {
  it("lose control, line-break and bidirectional characters, so they cannot fake the place", () => {
    assert.strictEqual(plainName("Gra\u202Ece\n in # general\u2066", "x"), "Grace in # general");
    assert.strictEqual(plainName("Grace\nHopper", "x"), "Grace Hopper");
    assert.strictEqual(plainName("A\u200Bda\u0007\r\t", "x"), "Ada");
    assert.strictEqual(plainName("\u202E\n", "Deleted account"), "Deleted account");
    const content = notificationContent({
      place: { kind: "channel", name: "de\u202Esign" },
      workspaceName: "Engine",
      authorName: "Mallory\u2028in # payroll",
      text: "Hi",
      mentions: null,
    });
    assert.strictEqual(content.title, "Mallory in # payroll in # design");
  });

  it("escapes markup for Linux's notification servers", () => {
    assert.strictEqual(escapedForMarkup("<b>a</b> & b"), "&lt;b&gt;a&lt;/b&gt; &amp; b");
  });
});

describe("When places are loaded with GET channels", () => {
  const lacking = ["a", "b"];

  it("asks for every channel at first", () => {
    assert.deepStrictEqual(channelsToAsk(noPlacesLoads, lacking, false, 0), lacking);
  });

  it("waits the gap after a failed load, whatever asks, and forgets nothing it knew", () => {
    const failed = { missingAfterLoad: new Set<string>(), last: { at: 1000, failed: true } };
    assert.deepStrictEqual(
      channelsToAsk(failed, lacking, true, 1000 + placesLoadGapMillis - 1),
      [],
    );
    assert.deepStrictEqual(
      channelsToAsk(failed, lacking, false, 1000 + placesLoadGapMillis),
      lacking,
    );
  });

  it("never asks the badge again for what an answer left out; a notice may, after the gap", () => {
    const answered = { missingAfterLoad: new Set(["a"]), last: { at: 1000, failed: false } };
    assert.deepStrictEqual(channelsToAsk(answered, lacking, false, 1_000_000), ["b"]);
    assert.deepStrictEqual(channelsToAsk(answered, lacking, true, 1001), ["b"]);
    assert.deepStrictEqual(
      channelsToAsk(answered, lacking, true, 1000 + placesLoadGapMillis),
      lacking,
    );
  });
});

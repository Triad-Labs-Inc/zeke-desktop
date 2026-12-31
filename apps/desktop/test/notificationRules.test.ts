import { assert, describe, it } from "@effect/vitest";
import type { UnreadView } from "@zeke/shared";
import { channelToken, hereToken, personToken } from "@zeke/shared/mentionTokens";
import {
  bodyMaxLength,
  defaultNotifyRule,
  maxReactionEmojiShown,
  notificationContent,
  type NotifyPlace,
  type NotifyRule,
  plainName,
} from "@zeke/shared/notificationRules";
import {
  badgeCount,
  badgeText,
  channelsToAsk,
  escapedForMarkup,
  isNoted,
  notedChannels,
  notedPerChannel,
  noPlacesLoads,
  type NotifyFacts,
  notifyDecision,
  placesLoadGapMillis,
  reactionContent,
  type ReactedMessage,
  type ReactionGroup,
  type ReactionMemoryFacts,
  openReactionGroup,
  withoutReactionGroup,
  hasReactorNotified,
  notifiedReactorsPerAccount,
  nothingInRead,
  readAsNothingMax,
  wasReadAsNothing,
  withReadAsNothing,
  type ReadMessageFacts,
  reactionGroupKey,
  reactionGroupMillis,
  reactorNameIn,
  stillReacted,
  withNoted,
  withReaction,
  withReactorNotified,
} from "../src/main/notifications/notificationRules.ts";
import {
  emptyUnread,
  watchedChannel,
  withChannelOnScreen,
  withFocus,
  withShownPage,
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
const readMessage = (mentionsReader: boolean, mentionChange: number | null = null) => ({
  authorUserId: grace,
  isHistoryLine: false,
  mentionsReader,
  mentionChange,
});

/** Grace's live notice to Ada of a main-list message, nothing looked up yet. */
const facts = (overrides: Partial<NotifyFacts> = {}): NotifyFacts => ({
  ownUserId: ada,
  authorUserId: grace,
  mentions: noMention,
  inMainList: true,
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

  it("an edit notifies only as a mention, and only when this edit added the person's row", () => {
    const edit = { editChange: 7 };
    // No setting takes an edit whatever it says, a direct message's included.
    assert.strictEqual(decide({ ...edit, place: direct }), "no");
    assert.strictEqual(
      notifyDecision(
        { notifyAbout: "all", channel: "usual", reactions: true, paused: false },
        facts({ ...edit, place: design }),
      ),
      "no",
    );
    for (const mentions of [namesAda, saysChannel, saysHere]) {
      assert.strictEqual(decide({ ...edit, place: design, mentions }), "read-it");
      // Added by this edit.
      assert.strictEqual(
        decide({ ...edit, place: design, mentions, message: readMessage(true, 7) }),
        "notify",
      );
      // A row from the send, or from an earlier edit: told then, not again.
      assert.strictEqual(
        decide({ ...edit, place: design, mentions, message: readMessage(true, null) }),
        "no",
      );
      assert.strictEqual(
        decide({ ...edit, place: design, mentions, message: readMessage(true, 3) }),
        "no",
      );
      assert.strictEqual(
        decide({ ...edit, place: design, mentions, message: readMessage(false, null) }),
        "no",
      );
    }
    // In a direct message, too.
    assert.strictEqual(
      decide({ ...edit, place: direct, mentions: namesAda, message: readMessage(true, 7) }),
      "notify",
    );
    assert.strictEqual(
      decide({ ...edit, place: direct, mentions: namesAda, message: readMessage(true, null) }),
      "no",
    );
  });

  it("@here without a row for the person (they were not online) never notifies", () => {
    assert.strictEqual(
      decide({ place: design, mentions: saysHere, message: readMessage(false) }),
      "no",
    );
  });

  it("a plain reply notifies only as a mention, in a direct message too", () => {
    const reply = { inMainList: false };
    assert.strictEqual(decide({ ...reply, place: direct }), "no");
    assert.strictEqual(decide({ ...reply, place: direct, mentions: namesAda }), "read-it");
    assert.strictEqual(
      decide({ ...reply, place: direct, mentions: namesAda, message: readMessage(true) }),
      "notify",
    );
    assert.strictEqual(
      decide({ ...reply, place: design, mentions: namesAda, message: readMessage(true) }),
      "notify",
    );
    assert.strictEqual(decide({ ...reply, place: design, mentions: noMention }), "no");
    // A notice that does not say where it shows counts as a plain reply.
    assert.strictEqual(decide({ inMainList: undefined, place: direct }), "no");
  });
});

/**
 * The table at the top of `notificationRules.ts`, one row at a time: the
 * channel's own setting, the account's, and what each kind of message
 * comes to once its place is known and it is read.
 */
const rule = (
  channel: NotifyRule["channel"],
  notifyAbout: NotifyRule["notifyAbout"],
  reactions = true,
): NotifyRule => ({
  channel,
  notifyAbout,
  reactions,
  paused: false,
});

describe("The person's settings decide which messages notify", () => {
  /** What a message comes to under `settings`, once its place is known and it is read. */
  const outcome = (settings: NotifyRule, overrides: Partial<NotifyFacts>) => {
    const first = notifyDecision(settings, facts(overrides));
    if (first !== "read-it") return first;
    const mentioned = overrides.mentions === namesAda || overrides.mentions === saysChannel;
    return notifyDecision(settings, facts({ ...overrides, message: readMessage(mentioned) }));
  };
  const plainInChannel = { place: design };
  const mentionInChannel = { place: design, mentions: namesAda };
  const atChannel = { place: design, mentions: saysChannel };
  const plainDirect = { place: direct };
  const replyInChannel = { place: design, inMainList: false };
  const mentionInReply = { place: design, inMainList: false, mentions: namesAda };

  it("Nothing (mute) on the channel: never, whatever the account says", () => {
    for (const account of ["all", "direct-and-mentions", "nothing"] as const) {
      const muted = rule("nothing", account);
      for (const message of [plainInChannel, mentionInChannel, atChannel, plainDirect]) {
        // Not even the place is looked up.
        assert.strictEqual(notifyDecision(muted, facts(message)), "no");
        assert.strictEqual(outcome(muted, message), "no");
      }
    }
  });

  it("All new messages on the channel: every main-list message and any mention, whatever the account says", () => {
    for (const account of ["all", "direct-and-mentions", "nothing"] as const) {
      const all = rule("all", account);
      assert.strictEqual(outcome(all, plainInChannel), "notify");
      assert.strictEqual(outcome(all, mentionInChannel), "notify");
      assert.strictEqual(outcome(all, plainDirect), "notify");
      assert.strictEqual(outcome(all, replyInChannel), "no");
      assert.strictEqual(outcome(all, mentionInReply), "notify");
    }
  });

  it("Mentions only on the channel: only a mention, whatever the account says", () => {
    for (const account of ["all", "direct-and-mentions", "nothing"] as const) {
      const mentions = rule("mentions", account);
      assert.strictEqual(outcome(mentions, plainInChannel), "no");
      assert.strictEqual(outcome(mentions, mentionInChannel), "notify");
      assert.strictEqual(outcome(mentions, atChannel), "notify");
      // Not offered for a direct message, but the same if the server holds it.
      assert.strictEqual(outcome(mentions, plainDirect), "no");
      assert.strictEqual(outcome(mentions, mentionInReply), "notify");
    }
  });

  it("My usual setting with All new messages: every main-list message and any mention", () => {
    const usual = rule("usual", "all");
    assert.strictEqual(outcome(usual, plainInChannel), "notify");
    assert.strictEqual(outcome(usual, mentionInChannel), "notify");
    assert.strictEqual(outcome(usual, plainDirect), "notify");
    assert.strictEqual(outcome(usual, replyInChannel), "no");
    assert.strictEqual(outcome(usual, mentionInReply), "notify");
  });

  it("My usual setting with Direct messages and mentions: a direct message or a mention", () => {
    const usual = rule("usual", "direct-and-mentions");
    assert.deepStrictEqual(usual, defaultNotifyRule);
    assert.strictEqual(outcome(usual, plainInChannel), "no");
    assert.strictEqual(outcome(usual, mentionInChannel), "notify");
    // @channel and @here notify under this setting too.
    assert.strictEqual(outcome(usual, atChannel), "notify");
    assert.strictEqual(outcome(usual, plainDirect), "notify");
    assert.strictEqual(outcome(usual, replyInChannel), "no");
    assert.strictEqual(outcome(usual, mentionInReply), "notify");
  });

  it("My usual setting with Nothing: never, not even a mention or a direct message", () => {
    const usual = rule("usual", "nothing");
    for (const message of [plainInChannel, mentionInChannel, atChannel, plainDirect]) {
      assert.strictEqual(notifyDecision(usual, facts(message)), "no");
    }
  });

  it("a channel's own setting wins over the account's in both directions", () => {
    assert.strictEqual(outcome(rule("all", "nothing"), plainInChannel), "notify");
    assert.strictEqual(outcome(rule("nothing", "all"), plainInChannel), "no");
    assert.strictEqual(outcome(rule("mentions", "all"), plainInChannel), "no");
  });

  it("a channel the person is not known to be in never gets All new messages", () => {
    // A public channel only viewed, or one joined since the last answer.
    const notIn = rule("not-in-channel", "all");
    assert.strictEqual(outcome(notIn, plainInChannel), "no");
    assert.strictEqual(outcome(notIn, mentionInChannel), "notify");
    assert.strictEqual(outcome(notIn, atChannel), "notify");
    // A conversation that just reached the person still notifies.
    assert.strictEqual(outcome(notIn, plainDirect), "notify");
    assert.strictEqual(outcome(rule("not-in-channel", "nothing"), mentionInChannel), "no");
    assert.strictEqual(
      outcome(rule("not-in-channel", "direct-and-mentions"), plainInChannel),
      "no",
    );
  });

  it("under All new messages, the person's notes and their own messages still never notify", () => {
    const all = rule("all", "all");
    assert.strictEqual(outcome(all, { place: notes }), "no");
    assert.strictEqual(outcome(all, { place: design, authorUserId: ada }), "no");
    assert.strictEqual(outcome(all, { place: design, watched: true }), "no");
  });
});

describe("The channel the person is looking at", () => {
  const general = { accountId: ada, workspaceId: "engine", channelId: "general" };
  const onScreen = withShownPage(withChannelOnScreen(emptyUnread, general), "channel");

  it("is the channel on screen only while its page is shown and the window has focus", () => {
    assert.deepStrictEqual(watchedChannel(withFocus(onScreen, true)), general);
    assert.isUndefined(watchedChannel(onScreen));
    assert.isUndefined(watchedChannel(withShownPage(withFocus(onScreen, true), "other")));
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

/** The notification of a message with "Show the message" off. */
const hidden = (place: NotifyPlace, mentionsReader: boolean) =>
  notificationContent({
    place,
    workspaceName: "Engine",
    authorName: "Grace",
    sentByAgent: null,
    text: `${personToken(ada)} the secret plan`,
    mentions: { people: [{ userId: ada, name: "Ada" }], channel: false, here: false },
    showMessage: false,
    mentionsReader,
  });

describe("What a notification says", () => {
  it("names the sender in the channel, the workspace, and the text with mentions as names", () => {
    assert.deepStrictEqual(
      notificationContent({
        place: design,
        workspaceName: "Analytical Engine",
        authorName: "Grace",
        sentByAgent: null,
        text: `${personToken(ada)} and ${channelToken} and ${hereToken}, look`,
        mentions: { people: [{ userId: ada, name: "Ada" }], channel: true, here: true },
        showMessage: true,
        mentionsReader: true,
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
      sentByAgent: null,
      text: `Hello ${personToken("gone")}`,
      mentions: null,
      showMessage: true,
      mentionsReader: false,
    });
    assert.strictEqual(content.title, "Deleted account");
    assert.strictEqual(content.body, "Hello @unknown");
  });

  it("shows the text with its formatting markers left out, never as markup", () => {
    const content = notificationContent({
      place: direct,
      workspaceName: "Compilers",
      authorName: "Grace",
      sentByAgent: null,
      text: `*Ship it* ~today~ \`now\` [the plan](https://evil.example)\n- one\n- ${personToken(ada)}\n> <b>quoted</b>`,
      mentions: { people: [{ userId: ada, name: "Ada" }], channel: false, here: false },
      showMessage: true,
      mentionsReader: true,
    });
    assert.strictEqual(content.body, "Ship it today now the plan\n• one\n• @Ada\n<b>quoted</b>");
  });

  it("cuts a long text with an ellipsis, never inside a character", () => {
    const body = notificationContent({
      place: direct,
      workspaceName: "Compilers",
      authorName: "Grace",
      sentByAgent: null,
      text: "😀".repeat(bodyMaxLength + 10),
      mentions: null,
      showMessage: true,
      mentionsReader: false,
    }).body;
    assert.strictEqual(Array.from(body).length, bodyMaxLength);
    assert.isTrue(body.endsWith("😀…"));
  });

  it("with Show the message off, says only who wrote and where, never the text", () => {
    assert.deepStrictEqual(hidden(design, true), {
      title: "Grace in # design",
      subtitle: "Engine",
      body: "Mentioned you",
    });
    assert.deepStrictEqual(hidden(direct, false), {
      title: "Grace",
      subtitle: "Engine",
      body: "Sent you a message",
    });
    // A channel's message that mentions nobody (under All new messages).
    assert.deepStrictEqual(hidden(design, false), {
      title: "Grace in # design",
      subtitle: "Engine",
      body: "New message",
    });
    // A mention in a direct message is a mention first.
    assert.strictEqual(hidden(direct, true).body, "Mentioned you");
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
        notifySettings: [],
      },
      {
        accountId: ada,
        workspaceId: "compilers",
        channels: [{ channelId: "unknown", unreadCount: 4, mentionCount: 4 }],
        notifySettings: [],
      },
    ],
    newLine: null,
  };
  const places: Record<string, NotifyPlace> = { design, grace: direct };

  it("counts a direct message's unread count and a channel's mentions, and lists what it lacks", () => {
    assert.deepStrictEqual(
      badgeCount(view, (key) => places[key.channelId], ada),
      { count: 3 + 2, unknown: [{ accountId: ada, workspaceId: "compilers" }] },
    );
  });

  it("ignores workspaces belonging to an inactive account when activeAccountId is given", () => {
    const both: UnreadView = {
      ...view,
      workspaces: [
        ...view.workspaces,
        {
          accountId: grace,
          workspaceId: "engine",
          channels: [{ channelId: "grace", unreadCount: 9, mentionCount: 4 }],
          notifySettings: [],
        },
      ],
    };
    assert.deepStrictEqual(
      badgeCount(both, (key) => places[key.channelId], ada),
      { count: 3 + 2, unknown: [{ accountId: ada, workspaceId: "compilers" }] },
    );
    assert.deepStrictEqual(
      badgeCount(both, (key) => places[key.channelId], grace),
      { count: 9, unknown: [] },
    );
    assert.deepStrictEqual(
      badgeCount(both, (key) => places[key.channelId], null),
      { count: 0, unknown: [] },
    );
  });

  it("counts a muted channel's mentions, and only the mentions of a muted direct message", () => {
    const muted: UnreadView = {
      _tag: "UnreadView",
      workspaces: [
        {
          accountId: ada,
          workspaceId: "engine",
          channels: [
            { channelId: "design", unreadCount: 7, mentionCount: 2 },
            { channelId: "grace", unreadCount: 3, mentionCount: 1 },
          ],
          notifySettings: [
            { channelId: "design", setting: "nothing" },
            { channelId: "grace", setting: "nothing" },
          ],
        },
      ],
      newLine: null,
    };
    assert.deepStrictEqual(
      badgeCount(muted, (key) => places[key.channelId], ada),
      { count: 2 + 1, unknown: [] },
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
      sentByAgent: null,
      text: "Hi",
      mentions: null,
      showMessage: true,
      mentionsReader: false,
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

/** Grace's reaction to Ada's message, as its notice says, nothing looked up yet. */
const reactionFacts = (overrides: Partial<NotifyFacts> = {}): NotifyFacts => ({
  ownUserId: ada,
  reactorUserId: grace,
  inMainList: true,
  watched: false,
  ...overrides,
});

/** Ada's message, read, with Grace's reaction still on it. */
const adaMessage: ReadMessageFacts = {
  authorUserId: ada,
  isHistoryLine: false,
  mentionsReader: false,
  mentionChange: null,
  reactionStillThere: true,
};

/** Nothing remembered of the reactions to a message. */
const nothingRemembered: ReactionMemoryFacts = {
  reactorNotified: false,
  readAsNothing: false,
  groupOpen: false,
};

/**
 * What a reaction comes to under `settings`, once its place is known,
 * nothing is remembered of the message, and the message is read.
 */
const reactionOutcome = (settings: NotifyRule, overrides: Partial<NotifyFacts> = {}) => {
  const first = notifyDecision(settings, reactionFacts(overrides));
  if (first !== "find-place") return first;
  const placed = notifyDecision(settings, reactionFacts({ place: design, ...overrides }));
  if (placed !== "recall") return placed;
  const recalled = notifyDecision(
    settings,
    reactionFacts({ place: design, reactionMemory: nothingRemembered, ...overrides }),
  );
  if (recalled !== "read-it") return recalled;
  return notifyDecision(
    settings,
    reactionFacts({
      place: design,
      reactionMemory: nothingRemembered,
      message: adaMessage,
      ...overrides,
    }),
  );
};

describe("Whether a reaction to the person's message notifies", () => {
  it("follows the table: on, not muted and the account not Nothing", () => {
    for (const channel of ["usual", "all", "mentions", "not-in-channel"] as const) {
      for (const account of ["all", "direct-and-mentions"] as const) {
        assert.strictEqual(
          reactionOutcome(rule(channel, account)),
          "notify",
          `${channel} ${account}`,
        );
        assert.strictEqual(reactionOutcome(rule(channel, account, false)), "no", "switched off");
      }
      // The account's Nothing silences it, even in a channel set to notify.
      assert.strictEqual(reactionOutcome(rule(channel, "nothing")), "no");
    }
    for (const account of ["all", "direct-and-mentions", "nothing"] as const) {
      // Muted: not even the place is looked up.
      assert.strictEqual(notifyDecision(rule("nothing", account), reactionFacts()), "no");
    }
  });

  it("never for the person's own reaction, nor while they look at the channel", () => {
    assert.strictEqual(reactionOutcome(defaultNotifyRule, { reactorUserId: ada }), "no");
    assert.strictEqual(reactionOutcome(defaultNotifyRule, { watched: true }), "no");
  });

  it("is about the person's message: not someone else's, a history line, or one taken back", () => {
    const read = (message: Partial<ReadMessageFacts>) =>
      notifyDecision(
        defaultNotifyRule,
        reactionFacts({
          place: design,
          reactionMemory: nothingRemembered,
          message: { ...adaMessage, ...message },
        }),
      );
    assert.strictEqual(read({}), "notify");
    assert.strictEqual(read({ authorUserId: grace }), "no");
    assert.strictEqual(read({ authorUserId: null }), "no");
    assert.strictEqual(read({ isHistoryLine: true }), "no");
    assert.strictEqual(read({ reactionStillThere: false }), "no");
    // In any place but the person's notes, a plain reply included, with no mention needed.
    assert.strictEqual(
      notifyDecision(
        defaultNotifyRule,
        reactionFacts({
          place: direct,
          inMainList: false,
          reactionMemory: nothingRemembered,
          message: adaMessage,
        }),
      ),
      "notify",
    );
    assert.strictEqual(
      notifyDecision(defaultNotifyRule, reactionFacts({ place: notes, message: adaMessage })),
      "no",
    );
  });

  it("asks what is remembered once the place is known, and decides by it under the lock", () => {
    const placed = (memory: Partial<ReactionMemoryFacts>, message?: ReadMessageFacts) =>
      notifyDecision(
        defaultNotifyRule,
        reactionFacts({
          place: design,
          reactionMemory: { ...nothingRemembered, ...memory },
          message,
        }),
      );
    assert.strictEqual(
      notifyDecision(defaultNotifyRule, reactionFacts({ place: design })),
      "recall",
    );
    assert.strictEqual(placed({}), "read-it");
    // A group open: shown from what it kept, with no read.
    assert.strictEqual(placed({ groupOpen: true }), "notify");
    // Read within the minute as nothing to notify: no read again.
    assert.strictEqual(placed({ readAsNothing: true }), "no");
    assert.strictEqual(placed({ readAsNothing: true, groupOpen: true }), "no");
    // A reactor who already notified of this message: never again, read or not.
    assert.strictEqual(placed({ reactorNotified: true }), "no");
    assert.strictEqual(placed({ reactorNotified: true, groupOpen: true }), "no");
    assert.strictEqual(placed({ reactorNotified: true }, adaMessage), "no");
    // A read decides even with a group open: this reaction may be gone.
    assert.strictEqual(
      placed({ groupOpen: true }, { ...adaMessage, reactionStillThere: false }),
      "no",
    );
    // The rule and the focus still come first.
    assert.strictEqual(
      notifyDecision(
        rule("usual", "all", false),
        reactionFacts({ place: design, reactionMemory: { ...nothingRemembered, groupOpen: true } }),
      ),
      "no",
    );
    assert.strictEqual(
      notifyDecision(
        defaultNotifyRule,
        reactionFacts({
          place: design,
          watched: true,
          reactionMemory: { ...nothingRemembered, groupOpen: true },
        }),
      ),
      "no",
    );
  });
});

/** A 🎉 reaction of `count` people, naming `people`, the reader among them when `reacted`. */
const party = (count: number, people: ReadonlyArray<string>, reacted = false) => ({
  emoji: "🎉",
  count,
  reacted,
  people: people.map((userId) => ({ userId, name: userId })),
});

describe("Whether a reaction is still on the message", () => {
  it("reads the people named, and allows for those not named", () => {
    assert.isTrue(stillReacted([party(1, [grace])], "🎉", grace));
    assert.isFalse(stillReacted([party(1, ["linus"])], "🎉", grace));
    assert.isFalse(stillReacted([party(1, [grace])], "👍", grace));
    assert.isFalse(stillReacted([], "🎉", grace));
    // Eleven others: one is not named, and may be Grace.
    const named = Array.from({ length: 10 }, (_, index) => `p${String(index)}`);
    assert.isTrue(stillReacted([party(11, named)], "🎉", grace));
    // The reader's own counts in `count` but is never named.
    assert.isFalse(stillReacted([party(2, ["linus"], true)], "🎉", grace));
  });

  it("names a reactor from any emoji's people", () => {
    const reactions = [
      party(1, ["linus"]),
      { ...party(1, []), emoji: "👍", people: [{ userId: grace, name: "Grace" }] },
    ];
    assert.strictEqual(reactorNameIn(reactions, grace), "Grace");
    assert.isUndefined(reactorNameIn(reactions, "mary"));
  });
});

/** Priya's reaction with `emoji`. */
const priya = (emoji = "🎉") => ({ reactorUserId: "priya", reactorName: "Priya", emoji });

/** Ada's message reacted to, as a group keeps it. */
const reacted: ReactedMessage = {
  text: "Ship it **today**",
  mentions: null,
  target: {
    key: { accountId: ada, workspaceId: "w", channelId: "c" },
    messageId: "m1",
    threadParentId: null,
  },
};

/** Priya's one reaction 🎉, changed by `overrides`. */
const group = (overrides: Partial<ReactionGroup> = {}): ReactionGroup => ({
  id: "id",
  startedAt: 0,
  reactors: ["priya"],
  firstReactorName: "Priya",
  emoji: ["🎉"],
  message: reacted,
  ...overrides,
});

describe("Reactions to one message within a minute", () => {
  const key = { accountId: ada, workspaceId: "w", channelId: "c" };
  const groupKey = reactionGroupKey(key, "m1");

  it("make one notification: shown at the first, replaced by the rest, new after the minute", () => {
    const first = withReaction(new Map(), groupKey, priya(), 1_000, "id-1", reacted);
    assert.isFalse(first.replaces);
    assert.deepStrictEqual(first.group, {
      id: "id-1",
      startedAt: 1_000,
      reactors: ["priya"],
      firstReactorName: "Priya",
      emoji: ["🎉"],
      message: reacted,
    });
    // Another emoji from Priya, then three more people, two with an emoji already there.
    let groups = first.groups;
    let last = first;
    for (const [reaction, at] of [
      [priya("👍"), 2_000],
      [{ reactorUserId: "linus", reactorName: "Linus", emoji: "🎉" }, 3_000],
      [{ reactorUserId: "mary", reactorName: null, emoji: "🚀" }, 4_000],
      [{ reactorUserId: "quinn", reactorName: "Quinn", emoji: "👍" }, 60_999],
    ] as const) {
      last = withReaction(groups, groupKey, reaction, at, "unused", reacted);
      groups = last.groups;
      assert.isTrue(last.replaces);
      assert.strictEqual(last.group.id, "id-1");
    }
    assert.deepStrictEqual(last.group.reactors, ["priya", "linus", "mary", "quinn"]);
    assert.deepStrictEqual(last.group.emoji, ["🎉", "👍", "🚀"]);
    assert.strictEqual(last.group.firstReactorName, "Priya");
    // A minute after the first: a new notification, the old group forgotten.
    const later = withReaction(
      groups,
      groupKey,
      priya(),
      1_000 + reactionGroupMillis,
      "id-2",
      reacted,
    );
    assert.isFalse(later.replaces);
    assert.strictEqual(later.group.id, "id-2");
    assert.strictEqual(later.groups.size, 1);
  });

  it("keep the first read's message, open for the minute, and forget it after", () => {
    const first = withReaction(new Map(), groupKey, priya(), 1_000, "id-1", reacted);
    const edited = { ...reacted, text: "Changed" };
    const second = withReaction(first.groups, groupKey, priya("👍"), 2_000, "unused", edited);
    // A group keeps what its first read gave.
    assert.strictEqual(second.group.message, reacted);
    assert.strictEqual(openReactionGroup(second.groups, groupKey, 60_999), second.group);
    assert.isUndefined(openReactionGroup(second.groups, groupKey, 61_000));
    assert.isUndefined(openReactionGroup(second.groups, reactionGroupKey(key, "m2"), 2_000));
    // Its timer forgets it, unless a newer group took its place.
    assert.strictEqual(withoutReactionGroup(second.groups, groupKey, "id-1").size, 0);
    assert.strictEqual(withoutReactionGroup(second.groups, groupKey, "id-0"), second.groups);
  });

  it("say when a reaction changes nothing in its group", () => {
    const first = withReaction(new Map(), groupKey, priya(), 0, "id-1", reacted);
    assert.isTrue(first.changed);
    const same = withReaction(first.groups, groupKey, priya(), 10, "unused", reacted);
    assert.isTrue(same.replaces);
    assert.isFalse(same.changed);
    assert.isTrue(withReaction(first.groups, groupKey, priya("👍"), 10, "unused", reacted).changed);
  });

  it("remember who notified of which message, per account, up to a bound", () => {
    const other = { ...key, accountId: grace };
    let notified = withReactorNotified(new Map(), key, "m1", "priya");
    assert.isTrue(hasReactorNotified(notified, key, "m1", "priya"));
    assert.isFalse(hasReactorNotified(notified, key, "m2", "priya"));
    assert.isFalse(hasReactorNotified(notified, key, "m1", "linus"));
    assert.isFalse(hasReactorNotified(notified, other, "m1", "priya"));
    assert.isFalse(hasReactorNotified(notified, { ...key, channelId: "d" }, "m1", "priya"));
    // Past the bound, the oldest pair is forgotten first.
    for (let index = 0; index < notifiedReactorsPerAccount - 1; index += 1) {
      notified = withReactorNotified(notified, key, `n${String(index)}`, "priya");
    }
    assert.isTrue(hasReactorNotified(notified, key, "m1", "priya"));
    notified = withReactorNotified(notified, key, "last", "priya");
    assert.isFalse(hasReactorNotified(notified, key, "m1", "priya"));
    assert.isTrue(hasReactorNotified(notified, key, "n0", "priya"));
    assert.strictEqual(notified.get(ada)?.size, notifiedReactorsPerAccount);
  });

  it("remember a read with nothing to notify for a minute, the message's or one reactor's", () => {
    assert.strictEqual(nothingInRead(undefined, ada), "message");
    assert.strictEqual(nothingInRead({ ...adaMessage, authorUserId: grace }, ada), "message");
    assert.strictEqual(nothingInRead({ ...adaMessage, isHistoryLine: true }, ada), "message");
    assert.strictEqual(nothingInRead({ ...adaMessage, reactionStillThere: false }, ada), "reactor");
    assert.isUndefined(nothingInRead(adaMessage, ada));

    const whole = withReadAsNothing(new Map(), key, "m1", null, 1_000);
    assert.isTrue(wasReadAsNothing(whole, key, "m1", "priya", 1_000 + reactionGroupMillis - 1));
    assert.isFalse(wasReadAsNothing(whole, key, "m1", "priya", 1_000 + reactionGroupMillis));
    assert.isFalse(wasReadAsNothing(whole, key, "m2", "priya", 1_000));
    assert.isFalse(wasReadAsNothing(whole, { ...key, accountId: grace }, "m1", "priya", 1_000));
    const one = withReadAsNothing(new Map(), key, "m1", "priya", 1_000);
    assert.isTrue(wasReadAsNothing(one, key, "m1", "priya", 2_000));
    assert.isFalse(wasReadAsNothing(one, key, "m1", "linus", 2_000));
    // Old ones are forgotten as new ones come, and there are never too many.
    assert.strictEqual(
      withReadAsNothing(one, key, "m2", null, 1_000 + reactionGroupMillis).size,
      1,
    );
    let many: ReturnType<typeof withReadAsNothing> = new Map();
    for (let index = 0; index <= readAsNothingMax; index += 1) {
      many = withReadAsNothing(many, key, `m${String(index)}`, null, 1_000);
    }
    assert.strictEqual(many.size, readAsNothingMax);
    assert.isFalse(wasReadAsNothing(many, key, "m0", "priya", 1_000));
  });

  it("keep each message, and each account, apart", () => {
    const one = withReaction(new Map(), groupKey, priya(), 0, "id-1", reacted);
    const other = withReaction(
      one.groups,
      reactionGroupKey(key, "m2"),
      priya(),
      10,
      "id-2",
      reacted,
    );
    assert.isFalse(other.replaces);
    const elsewhere = withReaction(
      other.groups,
      reactionGroupKey({ ...key, accountId: grace }, "m1"),
      priya(),
      20,
      "id-3",
      reacted,
    );
    assert.isFalse(elsewhere.replaces);
    assert.strictEqual(elsewhere.groups.size, 3);
  });
});

describe("What a reaction's notification says", () => {
  const general: NotifyPlace = { kind: "channel", name: "general" };
  const content = (overrides: Partial<Parameters<typeof reactionContent>[0]> = {}) =>
    reactionContent({
      showMessage: true,
      place: general,
      workspaceName: "Analytical Engine",
      group: group(),
      ...overrides,
    });

  it("one person and one emoji: the emoji in the title, in a channel and in a conversation", () => {
    assert.deepStrictEqual(content(), {
      title: "Priya reacted 🎉 in # general",
      subtitle: "Analytical Engine",
      body: "To your message: Ship it today",
    });
    assert.strictEqual(content({ place: direct }).title, "Priya reacted 🎉");
  });

  it("with Show the message off, leaves the text out", () => {
    assert.strictEqual(content({ showMessage: false }).body, "");
    assert.strictEqual(content({ showMessage: false }).title, "Priya reacted 🎉 in # general");
  });

  it("several: counts people, with the emoji in the title", () => {
    const four = group({ reactors: ["priya", "a", "b", "c"], emoji: ["🎉", "👍"] });
    assert.deepStrictEqual(content({ group: four }), {
      title: "Priya and 3 others reacted 🎉 👍 in # general",
      subtitle: "Analytical Engine",
      body: "To your message: Ship it today",
    });
    assert.strictEqual(
      content({ group: group({ reactors: ["priya", "a"] }) }).title,
      "Priya and 1 other reacted 🎉 in # general",
    );
    assert.deepStrictEqual(content({ group: four, place: direct, showMessage: false }), {
      title: "Priya and 3 others reacted 🎉 👍",
      subtitle: "Analytical Engine",
      body: "",
    });
  });

  it("shows at most a few emoji, and Someone for a reactor it could not name", () => {
    const many = ["🎉", "👍", "🚀", "❤️", "👀", "🙌", "🔥"];
    assert.strictEqual(many.length > maxReactionEmojiShown, true);
    assert.deepStrictEqual(
      content({ group: group({ reactors: ["x", "y"], emoji: many }), showMessage: false }),
      {
        title: "Priya and 1 other reacted 🎉 👍 🚀 ❤️ 👀 … in # general",
        subtitle: "Analytical Engine",
        body: "",
      },
    );
    assert.strictEqual(
      content({ group: group({ firstReactorName: null }) }).title,
      "Someone reacted 🎉 in # general",
    );
    assert.strictEqual(
      content({ group: group({ firstReactorName: "Pri\u202Eya" }) }).title,
      "Priya reacted 🎉 in # general",
    );
  });

  it("writes mentions as people read them, and cuts a long text", () => {
    const mentioned = content({
      group: group({
        message: {
          ...reacted,
          text: `Thanks ${personToken(grace)}`,
          mentions: { people: [{ userId: grace, name: "Grace" }], channel: false, here: false },
        },
      }),
    });
    assert.strictEqual(mentioned.body, "To your message: Thanks @Grace");
    const long = content({ group: group({ message: { ...reacted, text: "a".repeat(500) } }) }).body;
    assert.strictEqual(Array.from(long).length, bodyMaxLength);
    assert.isTrue(long.endsWith("…"));
  });
});

/** `settings`, paused. */
const paused = (settings: NotifyRule): NotifyRule => ({ ...settings, paused: true });

describe("Paused notifications", () => {
  it("silence a message, an edit and a reaction at every stage, under every setting", () => {
    const stages: ReadonlyArray<Partial<NotifyFacts>> = [
      {},
      { place: direct },
      { place: direct, message: readMessage(false) },
      { place: design, mentions: namesAda, message: readMessage(true) },
      { editChange: 7, place: design, mentions: namesAda, message: readMessage(true, 7) },
    ];
    for (const channel of ["usual", "all", "mentions", "not-in-channel"] as const) {
      for (const account of ["all", "direct-and-mentions"] as const) {
        const settings = rule(channel, account);
        for (const stage of stages) {
          assert.strictEqual(notifyDecision(paused(settings), facts(stage)), "no");
        }
        assert.strictEqual(reactionOutcome(paused(settings)), "no", `${channel} ${account}`);
        // The same rule, not paused, still notifies for a reaction.
        assert.strictEqual(reactionOutcome(settings), "notify");
      }
    }
    // A direct message and a mention, which notify under the defaults.
    assert.strictEqual(
      notifyDecision(defaultNotifyRule, facts({ place: direct, message: readMessage(false) })),
      "notify",
    );
    assert.strictEqual(
      notifyDecision(
        paused(defaultNotifyRule),
        facts({ place: direct, message: readMessage(false) }),
      ),
      "no",
    );
  });
});

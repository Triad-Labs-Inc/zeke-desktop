import { assert, describe, it } from "@effect/vitest";
import {
  bodyMaxLength,
  defaultNotifyRule,
  docCommentNotificationContent,
  docPublicLinkNotificationContent,
  effectiveRule,
  maxReactionEmojiShown,
  notificationContent,
  type NotifyPlace,
  type NotifyRule,
  plainName,
  reactionNotificationContent,
  shouldNotifyForDocActivity,
  shouldNotifyForMessage,
  shouldNotifyForReaction,
  takesWithoutMention,
} from "../src/notificationRules.ts";

/**
 * The notification rules the desktop app and the server's mobile pushes
 * share: the setting that decides, whether a message or a reaction
 * notifies, and the words of each.
 */

const channel: NotifyPlace = { kind: "channel", name: "design" };
const direct: NotifyPlace = { kind: "conversation", isNotes: false };
const notes: NotifyPlace = { kind: "conversation", isNotes: true };

const rule = (overrides: Partial<NotifyRule> = {}): NotifyRule => ({
  ...defaultNotifyRule,
  ...overrides,
});

const message = (
  overrides: Partial<Parameters<typeof shouldNotifyForMessage>[0]> = {},
): Parameters<typeof shouldNotifyForMessage>[0] => ({
  rule: rule(),
  recipientUserId: "ada",
  authorUserId: "grace",
  place: channel,
  inMainList: true,
  isHistoryLine: false,
  mentionsRecipient: false,
  ...overrides,
});

const reaction = (
  overrides: Partial<Parameters<typeof shouldNotifyForReaction>[0]> = {},
): Parameters<typeof shouldNotifyForReaction>[0] => ({
  rule: rule(),
  recipientUserId: "ada",
  authorUserId: "ada",
  reactorUserId: "grace",
  place: channel,
  isHistoryLine: false,
  ...overrides,
});

describe("effectiveRule", () => {
  it("lets the channel's setting win in both directions, and usual defer to the account's", () => {
    assert.strictEqual(effectiveRule(rule({ notifyAbout: "nothing", channel: "all" })), "all");
    assert.strictEqual(effectiveRule(rule({ notifyAbout: "all", channel: "nothing" })), "nothing");
    assert.strictEqual(
      effectiveRule(rule({ notifyAbout: "all", channel: "mentions" })),
      "mentions",
    );
    assert.strictEqual(effectiveRule(rule({ notifyAbout: "all", channel: "usual" })), "all");
    assert.strictEqual(
      effectiveRule(rule({ notifyAbout: "direct-and-mentions" })),
      "direct-and-mentions",
    );
  });

  it("never takes every message in a channel the person is not known to be in", () => {
    assert.strictEqual(
      effectiveRule(rule({ notifyAbout: "all", channel: "not-in-channel" })),
      "direct-and-mentions",
    );
    assert.strictEqual(
      effectiveRule(rule({ notifyAbout: "nothing", channel: "not-in-channel" })),
      "nothing",
    );
  });
});

describe("takesWithoutMention", () => {
  it("takes main-list messages under all, direct messages under direct-and-mentions, never a plain reply", () => {
    assert.isTrue(takesWithoutMention("all", channel, true));
    assert.isFalse(takesWithoutMention("all", channel, false));
    assert.isTrue(takesWithoutMention("direct-and-mentions", direct, true));
    assert.isFalse(takesWithoutMention("direct-and-mentions", channel, true));
    assert.isFalse(takesWithoutMention("direct-and-mentions", direct, false));
    assert.isFalse(takesWithoutMention("mentions", direct, true));
  });
});

describe("shouldNotifyForMessage", () => {
  it("follows the table of the two settings", () => {
    // Defaults: a direct message or a mention.
    assert.isFalse(shouldNotifyForMessage(message()));
    assert.isTrue(shouldNotifyForMessage(message({ place: direct })));
    assert.isTrue(shouldNotifyForMessage(message({ mentionsRecipient: true })));
    // All new messages.
    assert.isTrue(shouldNotifyForMessage(message({ rule: rule({ notifyAbout: "all" }) })));
    // Mentions only, whatever the account says.
    const mentionsOnly = rule({ notifyAbout: "all", channel: "mentions" });
    assert.isFalse(shouldNotifyForMessage(message({ rule: mentionsOnly })));
    assert.isFalse(shouldNotifyForMessage(message({ rule: mentionsOnly, place: direct })));
    assert.isTrue(shouldNotifyForMessage(message({ rule: mentionsOnly, mentionsRecipient: true })));
    // Muted, or the account's Nothing under usual: not even a mention.
    for (const silent of [
      rule({ channel: "nothing" }),
      rule({ notifyAbout: "nothing" }),
      rule({ notifyAbout: "all", channel: "nothing" }),
    ]) {
      assert.isFalse(
        shouldNotifyForMessage(message({ rule: silent, mentionsRecipient: true, place: direct })),
      );
    }
    // The channel's All beats the account's Nothing.
    assert.isTrue(
      shouldNotifyForMessage(message({ rule: rule({ notifyAbout: "nothing", channel: "all" }) })),
    );
  });

  it("skips a pause, a history line, the person's own message and their notes, before anything", () => {
    const all = rule({ notifyAbout: "all" });
    assert.isFalse(
      shouldNotifyForMessage(
        message({ rule: { ...all, paused: true }, mentionsRecipient: true, place: direct }),
      ),
    );
    assert.isFalse(
      shouldNotifyForMessage(message({ rule: all, isHistoryLine: true, mentionsRecipient: true })),
    );
    assert.isFalse(
      shouldNotifyForMessage(message({ rule: all, authorUserId: "ada", mentionsRecipient: true })),
    );
    assert.isFalse(shouldNotifyForMessage(message({ rule: all, place: notes })));
    // A deleted account or a person only in Slack is someone else.
    assert.isTrue(shouldNotifyForMessage(message({ rule: all, authorUserId: null })));
  });

  it("takes a plain reply only as a mention, and an edit only as a mention", () => {
    const all = rule({ notifyAbout: "all" });
    assert.isFalse(shouldNotifyForMessage(message({ rule: all, inMainList: false })));
    assert.isTrue(
      shouldNotifyForMessage(message({ rule: all, inMainList: false, mentionsRecipient: true })),
    );
    assert.isFalse(shouldNotifyForMessage(message({ rule: all, isEdit: true })));
    assert.isFalse(shouldNotifyForMessage(message({ place: direct, isEdit: true })));
    assert.isTrue(
      shouldNotifyForMessage(message({ rule: all, isEdit: true, mentionsRecipient: true })),
    );
  });
});

describe("shouldNotifyForReaction", () => {
  it("notifies the author of someone else's reaction under any setting but the silent ones", () => {
    assert.isTrue(shouldNotifyForReaction(reaction()));
    assert.isTrue(shouldNotifyForReaction(reaction({ rule: rule({ channel: "mentions" }) })));
    assert.isTrue(shouldNotifyForReaction(reaction({ rule: rule({ notifyAbout: "all" }) })));
    assert.isTrue(shouldNotifyForReaction(reaction({ place: direct })));
  });

  it("skips reactions off, Nothing even in a channel set to notify, a mute and a pause", () => {
    assert.isFalse(shouldNotifyForReaction(reaction({ rule: rule({ reactions: false }) })));
    assert.isFalse(
      shouldNotifyForReaction(reaction({ rule: rule({ notifyAbout: "nothing", channel: "all" }) })),
    );
    assert.isFalse(shouldNotifyForReaction(reaction({ rule: rule({ channel: "nothing" }) })));
    assert.isFalse(shouldNotifyForReaction(reaction({ rule: rule({ paused: true }) })));
  });

  it("skips someone else's message, the person's own reaction, notes and a history line", () => {
    assert.isFalse(shouldNotifyForReaction(reaction({ authorUserId: "grace" })));
    assert.isFalse(shouldNotifyForReaction(reaction({ authorUserId: null })));
    assert.isFalse(shouldNotifyForReaction(reaction({ reactorUserId: "ada" })));
    assert.isFalse(shouldNotifyForReaction(reaction({ place: notes })));
    assert.isFalse(shouldNotifyForReaction(reaction({ isHistoryLine: true })));
  });
});

describe("notificationContent", () => {
  const facts = {
    showMessage: true,
    mentionsReader: false,
    place: channel,
    workspaceName: "Acme",
    authorName: "Grace",
    sentByAgent: null,
    text: "**Ship** it, <@ada>",
    mentions: { people: [{ userId: "ada", name: "Ada" }], channel: false, here: false },
  };

  it("names the author and the channel, and shows the text plain with names", () => {
    assert.deepStrictEqual(notificationContent(facts), {
      title: "Grace in # design",
      subtitle: "Acme",
      body: "Ship it, @Ada",
    });
    assert.strictEqual(notificationContent({ ...facts, place: direct }).title, "Grace");
    assert.strictEqual(
      notificationContent({ ...facts, authorName: null }).title,
      "Deleted account in # design",
    );
    const long = notificationContent({ ...facts, text: "a".repeat(bodyMaxLength + 50) });
    assert.strictEqual(Array.from(long.body).length, bodyMaxLength);
    assert.isTrue(long.body.endsWith("…"));
  });

  it("never shows the text with Show the message off", () => {
    const hidden = { ...facts, showMessage: false };
    assert.deepStrictEqual(notificationContent(hidden), {
      title: "Grace in # design",
      subtitle: "Acme",
      body: "New message",
    });
    assert.strictEqual(
      notificationContent({ ...hidden, mentionsReader: true }).body,
      "Mentioned you",
    );
    assert.strictEqual(
      notificationContent({ ...hidden, place: direct }).body,
      "Sent you a message",
    );
  });

  it("ends with the agent that sent it, however long the text, and with the text left out", () => {
    const sent = { ...facts, sentByAgent: "Claude Code" };
    assert.strictEqual(notificationContent(sent).body, "Ship it, @Ada\nSent by Claude Code");
    const long = notificationContent({ ...sent, text: "a".repeat(bodyMaxLength + 50) }).body;
    assert.strictEqual(Array.from(long).length, bodyMaxLength);
    assert.isTrue(long.endsWith("a…\nSent by Claude Code"));
    // Only files: there is no text to say.
    assert.strictEqual(notificationContent({ ...sent, text: "" }).body, "Sent by Claude Code");
    assert.strictEqual(
      notificationContent({ ...sent, showMessage: false }).body,
      "New message\nSent by Claude Code",
    );
  });

  it("keeps a name from faking the place", () => {
    assert.strictEqual(plainName("Grace‮\nin # admins", "Someone"), "Grace in # admins");
    assert.strictEqual(plainName("​", "Someone"), "Someone");
  });
});

describe("reactionNotificationContent", () => {
  const facts = {
    showMessage: true,
    place: channel,
    workspaceName: "Acme",
    firstReactorName: "Bram",
    reactorCount: 1,
    emoji: ["🎉"],
    text: "Shipped <@ada>",
    mentions: { people: [{ userId: "ada", name: "Ada" }], channel: false, here: false },
  };

  it("names the first reactor, counts the others and shows the message", () => {
    assert.deepStrictEqual(reactionNotificationContent(facts), {
      title: "Bram reacted 🎉 in # design",
      subtitle: "Acme",
      body: "To your message: Shipped @Ada",
    });
    assert.strictEqual(
      reactionNotificationContent({ ...facts, reactorCount: 2, place: direct }).title,
      "Bram and 1 other reacted 🎉",
    );
    const many = reactionNotificationContent({
      ...facts,
      firstReactorName: null,
      reactorCount: 4,
      emoji: ["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣"],
    });
    assert.strictEqual(
      many.title,
      `Someone and 3 others reacted ${["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣"].slice(0, maxReactionEmojiShown).join(" ")} … in # design`,
    );
  });

  it("leaves the body empty with Show the message off", () => {
    assert.deepStrictEqual(reactionNotificationContent({ ...facts, showMessage: false }), {
      title: "Bram reacted 🎉 in # design",
      subtitle: "Acme",
      body: "",
    });
  });
});

describe("doc activity", () => {
  it("notifies unless paused or set to Nothing, whatever the channel rules say", () => {
    assert.isTrue(shouldNotifyForDocActivity({ notifyAbout: "all", paused: false }));
    assert.isTrue(
      shouldNotifyForDocActivity({ notifyAbout: "direct-and-mentions", paused: false }),
    );
    assert.isFalse(shouldNotifyForDocActivity({ notifyAbout: "nothing", paused: false }));
    assert.isFalse(shouldNotifyForDocActivity({ notifyAbout: "all", paused: true }));
  });

  it("words a comment, a reply and a mention, and hides the text when asked", () => {
    const facts = {
      showMessage: true,
      workspaceName: "Acme",
      authorName: "Priya",
      docTitle: "Launch plan",
      text: "Is March final?",
      mentions: null,
    } as const;
    assert.deepStrictEqual(docCommentNotificationContent({ ...facts, reason: "comment" }), {
      title: "Priya commented on Launch plan",
      subtitle: "Acme",
      body: "Is March final?",
    });
    assert.strictEqual(
      docCommentNotificationContent({ ...facts, reason: "reply" }).title,
      "Priya replied on Launch plan",
    );
    assert.strictEqual(
      docCommentNotificationContent({ ...facts, reason: "mention", docTitle: " " }).title,
      "Priya mentioned you in Untitled",
    );
    assert.deepStrictEqual(
      docCommentNotificationContent({ ...facts, reason: "mention", showMessage: false }),
      {
        title: "Priya mentioned you in Launch plan",
        subtitle: "Acme",
        body: "Mentioned you in a comment",
      },
    );
    const long = docCommentNotificationContent({
      ...facts,
      reason: "comment",
      text: "a".repeat(bodyMaxLength + 20),
    });
    assert.strictEqual(Array.from(long.body).length, bodyMaxLength);
  });

  it("words a public link someone else turned on", () => {
    assert.deepStrictEqual(
      docPublicLinkNotificationContent({
        workspaceName: "Acme",
        enabledByName: null,
        docTitle: "Launch\u202eplan",
      }),
      {
        title: "Someone turned on a public link to Launchplan",
        subtitle: "Acme",
        body: "Anyone with the link can read this doc.",
      },
    );
  });
});

import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/lib/apiClient.ts";
import { badgeSettleMs, createBadgeController } from "../src/state/badgeController.ts";
import { uuidOf } from "./chatSamples.ts";
import { fakeAppActivity, fakeClock, noWait, scriptedFetch, settle } from "./fakes.ts";

const serverOrigin = "https://work.zeke.so";
const badgePath = "GET /api/push/badge";
/** A channel of the open workspace; anything else may be a conversation. */
const channelId = uuidOf(2, 2);
const conversationId = uuidOf(3, 2);

const ada = { accountId: "adaUser01", token: "ada-token" };
const bram = { accountId: "bramUser02", token: "bram-token" };

const setup = () => {
  const net = scriptedFetch(serverOrigin);
  const api = createApiClient({
    serverOrigin,
    scheme: "zeke-mobile",
    fetch: net.fetch,
    getRetries: 0,
    sleep: noWait,
  });
  const clock = fakeClock();
  const activity = fakeAppActivity();
  const badges: Array<number> = [];
  const sessionEnded: Array<string> = [];
  const badge = createBadgeController({
    api,
    setTimer: clock.setTimer,
    appActivity: activity.activity,
    setBadge: (count) => badges.push(count),
    onSessionEnded: (accountId) => sessionEnded.push(accountId),
    isChannel: (id) => id === channelId,
  });
  badge.start();
  /** Answers the waiting badge read with `count`. */
  const answer = async (count: number) => {
    net.next(badgePath).answer(200, { _tag: "AppBadge", count });
    await settle();
  };
  return { net, clock, activity, badge, badges, sessionEnded, answer };
};

describe("the app icon's badge", () => {
  it("shows the server's count for the account, read at once and cleared on sign-out", async () => {
    const { net, badge, badges, answer } = setup();
    badge.bindAccount(ada);
    await settle();
    expect(net.next(badgePath).request.headers["authorization"]).toBe("Bearer ada-token");
    await answer(5);
    expect(badges).toEqual([5]);
    badge.bindAccount(null);
    expect(badges).toEqual([5, 0]);
    expect(net.asked(badgePath)).toHaveLength(1);
  });

  it("reads again once per burst of notices that move unread state, and not for others", async () => {
    const { net, clock, badge, badges, answer } = setup();
    badge.bindAccount(ada);
    await settle();
    await answer(1);
    const noMentions = { userIds: [], channel: false, here: false };

    badge.heard({
      _tag: "ChannelMessage",
      channelId: conversationId,
      sequence: 2,
      authorUserId: "bramUser02",
      mentions: noMentions,
    });
    badge.heard({
      _tag: "ChannelMessage",
      channelId,
      sequence: 3,
      authorUserId: null,
      mentions: { ...noMentions, userIds: [ada.accountId] },
    });
    badge.heard({ _tag: "ChannelRead", channelId, lastReadSequence: 3 });
    await clock.advance(badgeSettleMs - 1);
    expect(net.asked(badgePath)).toHaveLength(1);
    await clock.advance(1);
    await answer(2);
    expect(net.asked(badgePath)).toHaveLength(2);
    expect(badges).toEqual([1, 2]);

    // A channel message that mentions someone else, the person's own message, a
    // reaction, typing and presence never move the badge.
    badge.heard({
      _tag: "ChannelMessage",
      channelId,
      sequence: 4,
      authorUserId: "bramUser02",
      mentions: { ...noMentions, userIds: ["graceUser03"] },
    });
    badge.heard({
      _tag: "ChannelMessage",
      channelId: conversationId,
      sequence: 5,
      authorUserId: ada.accountId,
    });
    badge.heard({ _tag: "MessagesChanged", channelId, change: 1, reactionOnly: true });
    badge.heard({ _tag: "Typing", channelId, userId: "bramUser02", typing: true });
    badge.heard({ _tag: "Presence", userId: "bramUser02", presence: "online" });
    await clock.advance(badgeSettleMs);
    expect(net.asked(badgePath)).toHaveLength(2);

    // A server that says nothing of mentions is read again.
    badge.heard({ _tag: "ChannelMessage", channelId, sequence: 6, authorUserId: "bramUser02" });
    await clock.advance(badgeSettleMs);
    expect(net.asked(badgePath)).toHaveLength(3);
  });

  it("reads again when the app comes back, the room connects, or a push arrives", async () => {
    const { net, clock, activity, badge, badges, answer } = setup();
    badge.bindAccount(ada);
    await settle();
    await answer(0);

    activity.set("background");
    activity.set("active");
    await clock.advance(badgeSettleMs);
    await answer(3);

    badge.liveStatus("reconnecting");
    badge.liveStatus("connected");
    await clock.advance(badgeSettleMs);
    await answer(3);

    badge.pushArrived();
    await clock.advance(badgeSettleMs);
    await answer(4);
    expect(net.asked(badgePath)).toHaveLength(4);
    expect(badges).toEqual([0, 3, 3, 4]);
  });

  it("keeps the badge when a read fails, and reads nothing again for the same session", async () => {
    const { net, clock, badge, badges, sessionEnded, answer } = setup();
    badge.bindAccount(ada);
    await settle();
    await answer(2);
    badge.bindAccount({ ...ada });
    badge.pushArrived();
    await clock.advance(badgeSettleMs);
    net.next(badgePath).answer(503, { _tag: "WorkspacesUnavailable", message: "Try again." });
    await settle();
    expect(net.asked(badgePath)).toHaveLength(2);
    expect(badges).toEqual([2]);
    expect(sessionEnded).toEqual([]);
  });

  it("leaves the icon as it is once stopped, and drops an answer still on its way", async () => {
    const { net, clock, activity, badge, badges } = setup();
    badge.bindAccount(ada);
    await settle();
    badge.pushArrived();
    badge.stop();
    badge.bindAccount(null);
    net.next(badgePath).answer(200, { _tag: "AppBadge", count: 7 });
    await settle();
    activity.set("active");
    await clock.advance(badgeSettleMs);
    expect(badges).toEqual([]);
    expect(net.asked(badgePath)).toHaveLength(1);
  });

  it("drops an answer for an account no longer signed in, and hands on a session that ended", async () => {
    const { net, badge, badges, sessionEnded, answer } = setup();
    badge.bindAccount(ada);
    await settle();
    badge.bindAccount(bram);
    await answer(9);
    // Bram's read waits for Ada's to finish (one at a time), then is answered.
    await settle();
    net.next(badgePath).answer(401, { _tag: "NotSignedIn", message: "Sign in again." });
    await settle();
    expect(badges).toEqual([]);
    expect(sessionEnded).toEqual([bram.accountId]);
  });
});

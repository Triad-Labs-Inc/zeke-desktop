import { assert, describe, it } from "@effect/vitest";
import { DateTime, Predicate } from "effect";
import {
  type LiveNotice,
  liveCheckDeadlineSeconds,
  liveCloseCodes,
  writeLiveNotice,
} from "@zeke/shared";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import {
  applyCommand,
  check,
  closingDue,
  connect,
  disconnect,
  emptyRoom,
  expire,
  heartbeatSilenceMilliseconds,
  maxConnectionsPerPerson,
  nextAlarmAt,
  onlineUserIds,
  rebuildRoom,
  receive,
  type RoomConnection,
  type RoomMember,
  type RoomOutcome,
  type RoomState,
  silentAtLimitMilliseconds,
  silentConnections,
  stateWrites,
  sweepIntervalMilliseconds,
} from "../src/live/roomRouting.ts";

/**
 * The room's rules as pure functions (`roomRouting.ts`), with several
 * people:
 *
 * - Ada, the owner: in general, #secret (private) and #news (public).
 * - Grace, an admin: in general and #secret.
 * - Linus, a member: in general and #guests.
 * - Mary, a guest until an hour from now: in #guests only.
 * - Quinn, a guest: in no channel.
 *
 * Ada and Mary also share a conversation (`adaAndMary`), which routes like
 * a private channel but must never let Mary hear Ada's presence: every
 * presence test below proves that too.
 */

const now = 1_800_000_000_000;
const hour = 60 * 60_000;
const day = 24 * hour;
const checkDeadline = liveCheckDeadlineSeconds * 1000;

const general = "00000000-0000-4000-8000-000000000001";
const secret = "00000000-0000-4000-8000-000000000002";
const news = "00000000-0000-4000-8000-000000000003";
const guests = "00000000-0000-4000-8000-000000000004";
const adaAndMary = "00000000-0000-4000-8000-000000000005";

/**
 * When the Worker read the notes below, by Postgres' clock in epoch
 * microseconds: a second before `now`.
 */
const readAtMicros = (now - 1000) * 1000;

const members: Record<string, RoomMember> = {
  ada: {
    userId: "ada",
    role: "owner",
    accessEndsAt: null,
    channelIds: [general, secret, news],
    conversationIds: [adaAndMary],
    spaceIds: [],
    readAtMicros,
  },
  grace: {
    userId: "grace",
    role: "admin",
    accessEndsAt: null,
    channelIds: [general, secret],
    conversationIds: [],
    spaceIds: [],
    readAtMicros,
  },
  linus: {
    userId: "linus",
    role: "member",
    accessEndsAt: null,
    channelIds: [general, guests],
    conversationIds: [],
    spaceIds: [],
    readAtMicros,
  },
  mary: {
    userId: "mary",
    role: "guest",
    accessEndsAt: now + hour,
    channelIds: [guests],
    conversationIds: [adaAndMary],
    spaceIds: [],
    readAtMicros,
  },
  quinn: {
    userId: "quinn",
    role: "guest",
    accessEndsAt: null,
    channelIds: [],
    conversationIds: [],
    spaceIds: [],
    readAtMicros,
  },
};

/**
 * `name`'s note as the Worker reads it again for a reconnect at `now`:
 * after the notes above, as a fresh read always is.
 */
const reread = (name: string): RoomMember => ({ ...members[name]!, readAtMicros: now * 1000 });

/** `name`'s connection, opened at `now` with session `<name>-session`. */
const connectionOf = (name: string, overrides: Partial<RoomConnection> = {}): RoomConnection => ({
  connectionId: `${name}-1`,
  userId: name,
  sessionId: `${name}-session`,
  sessionExpiresAt: now + day,
  connectedAt: now,
  checkedAt: now,
  viewing: null,
  presence: "online",
  client: "desktop",
  ...overrides,
});

/** A room where everyone above has one connection. */
const fullRoom = (): RoomState => {
  let state = emptyRoom;
  for (const name of Object.keys(members)) {
    const member = members[name];
    if (member !== undefined) {
      state = connect(state, { connection: connectionOf(name), member }, now).state;
    }
  }
  return state;
};

/** The connections that got `notice` kind, by connection id. */
const recipients = (outcome: RoomOutcome, tag: LiveNotice["_tag"]) =>
  outcome.deliveries
    .filter((delivery) => Predicate.isTagged(delivery.notice, tag))
    .map((delivery) => delivery.connectionId)
    .toSorted();

/** The `Presence` notices `connectionId` got, as "user:presence". */
const presenceSeenBy = (outcome: RoomOutcome, connectionId: string) =>
  outcome.deliveries
    .filter((delivery) => delivery.connectionId === connectionId)
    .flatMap((delivery) =>
      Predicate.isTagged(delivery.notice, "Presence")
        ? [`${delivery.notice.userId}:${delivery.notice.presence}`]
        : [],
    )
    .toSorted();

/** A history line saved at sequence 7: no author to count it by. */
const message = (channelId: string, isPublic: boolean): RoomCommand => ({
  kind: "ChannelMessage",
  channelId,
  sequence: 7,
  isPublic,
  sent: null,
});

/**
 * `expire` at `at`, with every connection having pinged at `at`: only
 * deadlines close anything.
 */
const expireAt = (state: RoomState, at: number) =>
  expire(state, new Map([...state.connections.keys()].map((id) => [id, at])), at);

/** A time far past every deadline below, for the last sweep, so only deadlines set the alarm. */
const sweptLongAfter = now + 30 * day;

/** The Worker's read after a write found `userIds` with no note, at `at` (microseconds). */
const accessEndedAt = (userIds: ReadonlyArray<string>, at: number): RoomCommand => ({
  kind: "NotesRefreshed",
  read: { readAtMicros: at, notes: [], withoutNote: userIds },
  channelsChangedFor: userIds,
  inChannel: null,
  isPublic: false,
  membersChanged: true,
  thenMessage: null,
});

const typing = (state: RoomState, from: string, channelId: string, at = now) =>
  receive(
    state,
    {
      connectionId: `${from}-1`,
      message: { _tag: "Typing", channelId, typing: true },
      typingAllowed: true,
    },
    at,
  );

describe("connecting", () => {
  it("says hello with everyone a non-guest may see, and tells the others", () => {
    let state = emptyRoom;
    state = connect(
      state,
      { connection: connectionOf("grace"), member: members.grace! },
      now,
    ).state;
    const outcome = connect(state, { connection: connectionOf("ada"), member: members.ada! }, now);
    assert.deepStrictEqual(outcome.deliveries[0], {
      connectionId: "ada-1",
      notice: {
        _tag: "Hello",
        protocolVersion: 1,
        people: [
          { userId: "grace", presence: "online" },
          { userId: "ada", presence: "online" },
        ],
        hereNow: [],
      },
    });
    assert.deepStrictEqual(presenceSeenBy(outcome, "grace-1"), ["ada:online"]);
  });

  it("tells a guest only about people who share a channel with them", () => {
    const state = fullRoom();
    const reconnected = connect(
      disconnect(state, "mary-1", now).state,
      { connection: connectionOf("mary"), member: reread("mary") },
      now,
    );
    const hello = reconnected.deliveries[0]?.notice;
    assert.isTrue(Predicate.isTagged(hello, "Hello"));
    if (Predicate.isTagged(hello, "Hello")) {
      assert.deepStrictEqual(hello.people.map((person) => person.userId).toSorted(), [
        "linus",
        "mary",
      ]);
    }
    // Everyone but a guest who shares nothing with Mary hears she is back.
    assert.deepStrictEqual(recipients(reconnected, "Presence"), ["ada-1", "grace-1", "linus-1"]);
  });

  it("closes at once, telling nothing, a connect past a deadline since the Worker checked it", () => {
    const state = fullRoom();
    // Mary's guest access ended between the Worker's check and the upgrade.
    const accessOver = connect(
      state,
      {
        connection: connectionOf("mary", { connectionId: "mary-2" }),
        member: { ...reread("mary"), accessEndsAt: now },
      },
      now,
    );
    assert.deepStrictEqual(accessOver.closings, [
      { connectionId: "mary-2", code: liveCloseCodes.accessEnded, reason: "access ended" },
    ]);
    assert.deepStrictEqual(accessOver.deliveries, []);
    assert.strictEqual(accessOver.state, state);
    // Ada's session expired meanwhile.
    const sessionOver = connect(
      state,
      {
        connection: connectionOf("ada", { connectionId: "ada-2", sessionExpiresAt: now }),
        member: reread("ada"),
      },
      now,
    );
    assert.deepStrictEqual(sessionOver.closings, [
      { connectionId: "ada-2", code: liveCloseCodes.sessionEnded, reason: "session ended" },
    ]);
    assert.deepStrictEqual(sessionOver.deliveries, []);
    assert.strictEqual(sessionOver.state, state);
  });
});

describe("a channel's new message", () => {
  it("reaches only the people in a private channel", () => {
    const outcome = applyCommand(fullRoom(), message(secret, false), now);
    assert.deepStrictEqual(recipients(outcome, "ChannelMessage"), ["ada-1", "grace-1"]);
    assert.deepStrictEqual(outcome.deliveries[0]?.notice, {
      _tag: "ChannelMessage",
      channelId: secret,
      sequence: 7,
    });
  });

  it("reaches a non-guest viewing a public channel they are not in, but not a guest viewing it", () => {
    let state = fullRoom();
    for (const name of ["linus", "quinn"]) {
      state = receive(
        state,
        {
          connectionId: `${name}-1`,
          message: { _tag: "Viewing", channelId: news },
          typingAllowed: false,
        },
        now,
      ).state;
    }
    assert.deepStrictEqual(
      recipients(applyCommand(state, message(news, true), now), "ChannelMessage"),
      ["ada-1", "linus-1"],
    );
    // A private channel is never reached by viewing it.
    state = receive(
      state,
      {
        connectionId: "linus-1",
        message: { _tag: "Viewing", channelId: secret },
        typingAllowed: false,
      },
      now,
    ).state;
    assert.deepStrictEqual(
      recipients(applyCommand(state, message(secret, false), now), "ChannelMessage"),
      ["ada-1", "grace-1"],
    );
  });
});

describe("a sent message's author", () => {
  it("rides on the notice, so an app can count it as unread without asking", () => {
    const outcome = applyCommand(
      fullRoom(),
      {
        kind: "ChannelMessage",
        channelId: secret,
        sequence: 8,
        isPublic: false,
        sent: { authorUserId: null, inMainList: false, mentions: null },
      },
      now,
    );
    assert.deepStrictEqual(recipients(outcome, "ChannelMessage"), ["ada-1", "grace-1"]);
    assert.deepStrictEqual(outcome.deliveries[0]?.notice, {
      _tag: "ChannelMessage",
      channelId: secret,
      sequence: 8,
      authorUserId: null,
      inMainList: false,
    });
  });
});

describe("a sent message's mentions", () => {
  it("ride on the notice when someone got a mention, and never otherwise", () => {
    const mentions = { userIds: ["grace"], channel: false, here: true };
    const outcome = applyCommand(
      fullRoom(),
      {
        kind: "ChannelMessage",
        channelId: secret,
        sequence: 9,
        isPublic: false,
        sent: { authorUserId: "ada", inMainList: true, mentions },
      },
      now,
    );
    assert.deepStrictEqual(recipients(outcome, "ChannelMessage"), ["ada-1", "grace-1"]);
    for (const delivery of outcome.deliveries) {
      assert.deepStrictEqual(delivery.notice, {
        _tag: "ChannelMessage",
        channelId: secret,
        sequence: 9,
        authorUserId: "ada",
        inMainList: true,
        mentions,
      });
    }
    const firstEntry = applyCommand(
      fullRoom(),
      {
        kind: "NotesRefreshed",
        read: null,
        channelsChangedFor: [],
        inChannel: null,
        isPublic: false,
        membersChanged: false,
        thenMessage: {
          channelId: adaAndMary,
          sequence: 1,
          isPublic: false,
          sent: { authorUserId: "ada", inMainList: true, mentions },
        },
      },
      now,
    );
    const toMary = firstEntry.deliveries.find(
      (delivery) =>
        delivery.connectionId === "mary-1" && Predicate.isTagged(delivery.notice, "ChannelMessage"),
    );
    assert.deepInclude(toMary?.notice, { mentions });
  });
});

/** An edit at change 4, with nobody newly mentioned unless `extra` says so. */
const edited = (
  channelId: string,
  isPublic: boolean,
  extra: Partial<Extract<RoomCommand, { readonly kind: "MessagesChanged" }>> = {},
): RoomCommand => ({
  kind: "MessagesChanged",
  channelId,
  change: 4,
  isPublic,
  mentioned: null,
  mentionsRemoved: false,
  countsChanged: false,
  deletedSequence: null,
  reacted: null,
  ...extra,
});

describe("a channel's changed messages", () => {
  it("reach exactly the people a new message reaches, and carry no more than the change", () => {
    let state = fullRoom();
    for (const name of ["linus", "quinn"]) {
      state = receive(
        state,
        {
          connectionId: `${name}-1`,
          message: { _tag: "Viewing", channelId: news },
          typingAllowed: false,
        },
        now,
      ).state;
    }
    for (const [channelId, isPublic] of [
      [secret, false],
      [news, true],
      [adaAndMary, false],
    ] as const) {
      const outcome = applyCommand(state, edited(channelId, isPublic), now);
      assert.deepStrictEqual(
        recipients(outcome, "MessagesChanged"),
        recipients(applyCommand(state, message(channelId, isPublic), now), "ChannelMessage"),
        channelId,
      );
      assert.strictEqual(outcome.state, state);
      for (const delivery of outcome.deliveries) {
        assert.deepStrictEqual(delivery.notice, {
          _tag: "MessagesChanged",
          channelId,
          change: 4,
        });
      }
    }
    assert.deepStrictEqual(
      recipients(applyCommand(state, edited(secret, false), now), "MessagesChanged"),
      ["ada-1", "grace-1"],
    );
  });

  it("say which message an edit newly mentions someone in, and whether one was taken away", () => {
    const mentions = { userIds: ["grace"], channel: false, here: false };
    const outcome = applyCommand(
      fullRoom(),
      edited(secret, false, {
        mentioned: {
          messageId: "00000000-0000-4000-8000-0000000000aa",
          sequence: 3,
          authorUserId: "ada",
          inMainList: false,
          mentions,
        },
        mentionsRemoved: true,
      }),
      now,
    );
    assert.deepStrictEqual(recipients(outcome, "MessagesChanged"), ["ada-1", "grace-1"]);
    for (const delivery of outcome.deliveries) {
      assert.deepStrictEqual(delivery.notice, {
        _tag: "MessagesChanged",
        channelId: secret,
        change: 4,
        message: {
          messageId: "00000000-0000-4000-8000-0000000000aa",
          sequence: 3,
          authorUserId: "ada",
          inMainList: false,
        },
        mentions,
        mentionsRemoved: true,
      });
    }
  });

  it("say when a delete may have changed someone's counts", () => {
    const outcome = applyCommand(
      fullRoom(),
      edited(secret, false, { mentionsRemoved: true, countsChanged: true, deletedSequence: 7 }),
      now,
    );
    assert.deepStrictEqual(recipients(outcome, "MessagesChanged"), ["ada-1", "grace-1"]);
    for (const delivery of outcome.deliveries) {
      assert.deepStrictEqual(delivery.notice, {
        _tag: "MessagesChanged",
        channelId: secret,
        change: 4,
        mentionsRemoved: true,
        countsChanged: true,
        deletedSequence: 7,
      });
    }
  });

  it("say when the change is a reaction alone, so apps may read it a moment later", () => {
    const outcome = applyCommand(fullRoom(), edited(secret, false, { reactionOnly: true }), now);
    assert.deepStrictEqual(recipients(outcome, "MessagesChanged"), ["ada-1", "grace-1"]);
    for (const delivery of outcome.deliveries) {
      assert.deepStrictEqual(delivery.notice, {
        _tag: "MessagesChanged",
        channelId: secret,
        change: 4,
        reactionOnly: true,
      });
    }
  });

  it("say when the change is messages the Slack history copy wrote, with the counts to ask for", () => {
    const outcome = applyCommand(
      fullRoom(),
      edited(secret, false, { copied: true, countsChanged: true, deletedSequence: 3 }),
      now,
    );
    assert.deepStrictEqual(recipients(outcome, "MessagesChanged"), ["ada-1", "grace-1"]);
    for (const delivery of outcome.deliveries) {
      assert.deepStrictEqual(delivery.notice, {
        _tag: "MessagesChanged",
        channelId: secret,
        change: 4,
        countsChanged: true,
        deletedSequence: 3,
        copied: true,
      });
    }
  });
});

/** A reaction by `reactorUserId` to a message `authorUserId` wrote. */
const reactedBy = (authorUserId: string, reactorUserId: string) => ({
  authorUserId,
  reactorUserId,
  messageId: "00000000-0000-4000-8000-0000000000bb",
  sequence: 5,
  emoji: "🎉",
});

describe("a reaction added to someone's message", () => {
  it("reaches only the author's connections, after the change everyone hears", () => {
    const state = connect(
      fullRoom(),
      { connection: connectionOf("ada", { connectionId: "ada-2" }), member: reread("ada") },
      now,
    ).state;
    const outcome = applyCommand(
      state,
      edited(secret, false, { reacted: reactedBy("ada", "grace") }),
      now,
    );
    assert.strictEqual(outcome.state, state);
    // The change itself is the same as with no reaction: it names nobody.
    assert.deepStrictEqual(recipients(outcome, "MessagesChanged"), ["ada-1", "ada-2", "grace-1"]);
    for (const delivery of outcome.deliveries.filter((entry) =>
      Predicate.isTagged(entry.notice, "MessagesChanged"),
    )) {
      assert.deepStrictEqual(delivery.notice, {
        _tag: "MessagesChanged",
        channelId: secret,
        change: 4,
      });
    }
    assert.deepStrictEqual(recipients(outcome, "MessageReacted"), ["ada-1", "ada-2"]);
    for (const delivery of outcome.deliveries.filter((entry) =>
      Predicate.isTagged(entry.notice, "MessageReacted"),
    )) {
      assert.deepStrictEqual(delivery.notice, {
        _tag: "MessageReacted",
        channelId: secret,
        messageId: "00000000-0000-4000-8000-0000000000bb",
        sequence: 5,
        emoji: "🎉",
        reactorUserId: "grace",
        change: 4,
      });
    }
    // Each connection hears the change before the reaction.
    const toAda = outcome.deliveries.filter((delivery) => delivery.connectionId === "ada-1");
    assert.lengthOf(toAda, 2);
    assert.isTrue(Predicate.isTagged(toAda[0]?.notice, "MessagesChanged"));
    assert.isTrue(Predicate.isTagged(toAda[1]?.notice, "MessageReacted"));
  });

  it("reaches nobody when the author no longer hears the channel", () => {
    // Linus is not in the private channel: the change does not reach him, nor this.
    const elsewhere = applyCommand(
      fullRoom(),
      edited(secret, false, { reacted: reactedBy("linus", "grace") }),
      now,
    );
    assert.deepStrictEqual(recipients(elsewhere, "MessageReacted"), []);
    assert.deepStrictEqual(recipients(elsewhere, "MessagesChanged"), ["ada-1", "grace-1"]);
  });
});

/**
 * A command as a Worker older than the room may send it during a deploy:
 * `fields`, typed loosely, since the room's type has fields that Worker
 * never knew.
 */
const fromOlderWorker = (fields: Record<string, unknown>): RoomCommand =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the very point: a shape the type no longer allows
  fields as unknown as RoomCommand;

describe("a command from a Worker older or newer than the room", () => {
  it("passes on a ChannelMessage's largest position, and leaves it out for a Worker from before positions or none known", () => {
    const state = fullRoom();
    const plain = { _tag: "ChannelMessage" as const, channelId: secret, sequence: 7 };
    const withPosition = applyCommand(
      state,
      {
        kind: "ChannelMessage",
        channelId: secret,
        sequence: 7,
        position: 41,
        isPublic: false,
        sent: null,
      },
      now,
    );
    assert.deepStrictEqual(recipients(withPosition, "ChannelMessage"), ["ada-1", "grace-1"]);
    for (const delivery of withPosition.deliveries) {
      assert.deepStrictEqual(delivery.notice, { ...plain, position: 41 });
    }
    for (const command of [
      fromOlderWorker({
        kind: "ChannelMessage",
        channelId: secret,
        sequence: 7,
        isPublic: false,
        sent: null,
      }),
      { ...message(secret, false), position: null },
    ]) {
      const outcome = applyCommand(state, command, now);
      assert.deepStrictEqual(recipients(outcome, "ChannelMessage"), ["ada-1", "grace-1"]);
      for (const delivery of outcome.deliveries) {
        assert.deepStrictEqual(delivery.notice, plain);
      }
    }
  });

  it("routes a MessagesChanged without the fields added after it, as one with none of them", () => {
    const state = fullRoom();
    const plain = { _tag: "MessagesChanged" as const, channelId: secret, change: 4 };
    // Before deletes (no countsChanged, deletedSequence) and reactions (no
    // reactionOnly, no reacted).
    const fromEdits = applyCommand(
      state,
      fromOlderWorker({
        kind: "MessagesChanged",
        channelId: secret,
        change: 4,
        isPublic: false,
        mentioned: null,
        mentionsRemoved: false,
      }),
      now,
    );
    // Before reactions (no reactionOnly, no reacted).
    const fromDeletes = applyCommand(
      state,
      fromOlderWorker({
        kind: "MessagesChanged",
        channelId: secret,
        change: 4,
        isPublic: false,
        mentioned: null,
        mentionsRemoved: true,
        countsChanged: true,
        deletedSequence: 7,
      }),
      now,
    );
    // With nothing but the first three fields.
    const bare = applyCommand(
      state,
      fromOlderWorker({ kind: "MessagesChanged", channelId: secret, change: 4, isPublic: false }),
      now,
    );
    for (const outcome of [fromEdits, bare]) {
      assert.deepStrictEqual(recipients(outcome, "MessagesChanged"), ["ada-1", "grace-1"]);
      assert.deepStrictEqual(recipients(outcome, "MessageReacted"), []);
      for (const delivery of outcome.deliveries) {
        assert.deepStrictEqual(delivery.notice, plain);
      }
    }
    assert.deepStrictEqual(recipients(fromDeletes, "MessagesChanged"), ["ada-1", "grace-1"]);
    assert.deepStrictEqual(recipients(fromDeletes, "MessageReacted"), []);
    for (const delivery of fromDeletes.deliveries) {
      assert.deepStrictEqual(delivery.notice, {
        ...plain,
        mentionsRemoved: true,
        countsChanged: true,
        deletedSequence: 7,
      });
    }
  });

  it("routes a reaction's MessagesChanged from before reaction notifications as reactionOnly, telling no author", () => {
    const outcome = applyCommand(
      fullRoom(),
      fromOlderWorker({
        kind: "MessagesChanged",
        channelId: secret,
        change: 4,
        isPublic: false,
        mentioned: null,
        mentionsRemoved: false,
        countsChanged: false,
        deletedSequence: null,
        reactionOnly: true,
      }),
      now,
    );
    assert.deepStrictEqual(recipients(outcome, "MessagesChanged"), ["ada-1", "grace-1"]);
    assert.deepStrictEqual(recipients(outcome, "MessageReacted"), []);
    for (const delivery of outcome.deliveries) {
      assert.deepStrictEqual(delivery.notice, {
        _tag: "MessagesChanged",
        channelId: secret,
        change: 4,
        reactionOnly: true,
      });
    }
  });

  it("reads a delete's counts without its sequence as counts with no sequence", () => {
    const outcome = applyCommand(
      fullRoom(),
      fromOlderWorker({
        kind: "MessagesChanged",
        channelId: secret,
        change: 4,
        isPublic: false,
        countsChanged: true,
      }),
      now,
    );
    for (const delivery of outcome.deliveries) {
      assert.deepStrictEqual(delivery.notice, {
        _tag: "MessagesChanged",
        channelId: secret,
        change: 4,
        countsChanged: true,
      });
    }
  });

  it("ignores a kind it does not know, from a newer Worker, and keeps its state", () => {
    const state = fullRoom();
    const outcome = applyCommand(
      state,
      fromOlderWorker({ kind: "SomethingNew", sessionId: "ada-session", channelId: secret }),
      now,
    );
    assert.strictEqual(outcome.state, state);
    assert.deepStrictEqual(outcome.deliveries, []);
    assert.deepStrictEqual(outcome.closings, []);
  });

  it("routes a known kind with extra fields from a newer Worker as it would without them", () => {
    const state = fullRoom();
    const withExtra = applyCommand(
      state,
      fromOlderWorker({ ...edited(secret, false), somethingNew: true }),
      now,
    );
    assert.deepStrictEqual(withExtra, applyCommand(state, edited(secret, false), now));
  });
});

describe("who is online", () => {
  it("is everyone with a live connection in use, once each, not away, gone or past a deadline", () => {
    let state = fullRoom();
    // Grace's app went idle; Linus has a second connection that is away.
    state = receive(
      state,
      { connectionId: "grace-1", message: { _tag: "Away" }, typingAllowed: true },
      now,
    ).state;
    state = connect(
      state,
      {
        connection: connectionOf("linus", { connectionId: "linus-2", presence: "away" }),
        member: reread("linus"),
      },
      now,
    ).state;
    // Quinn leaves.
    state = disconnect(state, "quinn-1", now).state;
    assert.deepStrictEqual([...onlineUserIds(state, now)].toSorted(), ["ada", "linus", "mary"]);
    // Past the check deadline, no connection is live.
    assert.deepStrictEqual(onlineUserIds(state, now + checkDeadline), []);
    assert.deepStrictEqual(onlineUserIds(emptyRoom, now), []);
  });
});

describe("a channel read", () => {
  it("reaches only the reader's own connections, every one of them", () => {
    const state = connect(
      fullRoom(),
      { connection: connectionOf("ada", { connectionId: "ada-2" }), member: reread("ada") },
      now,
    ).state;
    const outcome = applyCommand(
      state,
      { kind: "ChannelRead", userId: "ada", channelId: general, lastReadSequence: 12 },
      now,
    );
    assert.strictEqual(outcome.state, state);
    assert.deepStrictEqual(outcome.closings, []);
    assert.deepStrictEqual(outcome.deliveries, [
      {
        connectionId: "ada-1",
        notice: { _tag: "ChannelRead", channelId: general, lastReadSequence: 12 },
      },
      {
        connectionId: "ada-2",
        notice: { _tag: "ChannelRead", channelId: general, lastReadSequence: 12 },
      },
    ]);
  });

  it("reaches nobody when the reader has no live connection here", () => {
    const outcome = applyCommand(
      fullRoom(),
      { kind: "ChannelRead", userId: "eve", channelId: general, lastReadSequence: 1 },
      now,
    );
    assert.deepStrictEqual(outcome.deliveries, []);
    const late = applyCommand(
      fullRoom(),
      { kind: "ChannelRead", userId: "ada", channelId: general, lastReadSequence: 1 },
      now + day * 2,
    );
    assert.deepStrictEqual(late.deliveries, []);
  });
});

describe("a channel marked unread", () => {
  it("reaches only the person's own connections, every one of them, with no text", () => {
    const state = connect(
      fullRoom(),
      { connection: connectionOf("ada", { connectionId: "ada-2" }), member: reread("ada") },
      now,
    ).state;
    const counts = {
      markId: "5f0c6a3e-8a52-4d8e-9c1f-3b2a7d4e6f10",
      lastReadSequence: 4,
      latestSequence: 9,
      unreadCount: 3,
      mentionCount: 1,
    };
    const outcome = applyCommand(
      state,
      { kind: "ChannelUnread", userId: "ada", channelId: general, ...counts },
      now,
    );
    assert.strictEqual(outcome.state, state);
    assert.deepStrictEqual(outcome.closings, []);
    const notice = { _tag: "ChannelUnread" as const, channelId: general, ...counts };
    assert.deepStrictEqual(outcome.deliveries, [
      { connectionId: "ada-1", notice },
      { connectionId: "ada-2", notice },
    ]);
    const nobody = applyCommand(
      fullRoom(),
      { kind: "ChannelUnread", userId: "eve", channelId: general, ...counts },
      now,
    );
    assert.deepStrictEqual(nobody.deliveries, []);
  });
});

describe("a thread read", () => {
  it("reaches only the reader's own connections, every one of them", () => {
    const state = connect(
      fullRoom(),
      { connection: connectionOf("ada", { connectionId: "ada-2" }), member: reread("ada") },
      now,
    ).state;
    const parentMessageId = crypto.randomUUID();
    const outcome = applyCommand(
      state,
      {
        kind: "ThreadRead",
        userId: "ada",
        channelId: general,
        parentMessageId,
        lastSeenSequence: 7,
      },
      now,
    );
    const notice = {
      _tag: "ThreadRead" as const,
      channelId: general,
      parentMessageId,
      lastSeenSequence: 7,
    };
    assert.strictEqual(outcome.state, state);
    assert.deepStrictEqual(outcome.closings, []);
    assert.deepStrictEqual(outcome.deliveries, [
      { connectionId: "ada-1", notice },
      { connectionId: "ada-2", notice },
    ]);
    const nobody = applyCommand(
      fullRoom(),
      {
        kind: "ThreadRead",
        userId: "eve",
        channelId: general,
        parentMessageId,
        lastSeenSequence: 1,
      },
      now,
    );
    assert.deepStrictEqual(nobody.deliveries, []);
  });
});

describe("a thread follow", () => {
  it("reaches only the person's own connections, every one of them", () => {
    const state = connect(
      fullRoom(),
      { connection: connectionOf("ada", { connectionId: "ada-2" }), member: reread("ada") },
      now,
    ).state;
    const parentMessageId = crypto.randomUUID();
    const outcome = applyCommand(
      state,
      {
        kind: "ThreadFollow",
        userId: "ada",
        channelId: general,
        parentMessageId,
        following: false,
        lastSeenSequence: 0,
      },
      now,
    );
    const notice = {
      _tag: "ThreadFollow" as const,
      channelId: general,
      parentMessageId,
      following: false,
      lastSeenSequence: 0,
    };
    assert.strictEqual(outcome.state, state);
    assert.deepStrictEqual(outcome.closings, []);
    assert.deepStrictEqual(outcome.deliveries, [
      { connectionId: "ada-1", notice },
      { connectionId: "ada-2", notice },
    ]);
    const nobody = applyCommand(
      fullRoom(),
      {
        kind: "ThreadFollow",
        userId: "eve",
        channelId: general,
        parentMessageId,
        following: true,
        lastSeenSequence: 3,
      },
      now,
    );
    assert.deepStrictEqual(nobody.deliveries, []);
  });
});

/** The full room with a second connection of Ada's. */
const withSecondAda = () =>
  connect(
    fullRoom(),
    { connection: connectionOf("ada", { connectionId: "ada-2" }), member: reread("ada") },
    now,
  ).state;

describe("notification settings", () => {
  it("a channel's own setting reaches only that person's connections", () => {
    const state = withSecondAda();
    const outcome = applyCommand(
      state,
      { kind: "ChannelNotifyChanged", userId: "ada", channelId: general, setting: "nothing" },
      now,
    );
    assert.strictEqual(outcome.state, state);
    assert.deepStrictEqual(outcome.closings, []);
    const notice = {
      _tag: "ChannelNotifyChanged",
      channelId: general,
      setting: "nothing",
    } as const;
    assert.deepStrictEqual(outcome.deliveries, [
      { connectionId: "ada-1", notice },
      { connectionId: "ada-2", notice },
    ]);
  });

  it("the account's settings reach only that person's connections", () => {
    const state = withSecondAda();
    const outcome = applyCommand(
      state,
      { kind: "NotificationSettingsChanged", userId: "ada" },
      now,
    );
    assert.strictEqual(outcome.state, state);
    assert.deepStrictEqual(outcome.closings, []);
    assert.deepStrictEqual(outcome.deliveries, [
      { connectionId: "ada-1", notice: { _tag: "NotificationSettingsChanged" } },
      { connectionId: "ada-2", notice: { _tag: "NotificationSettingsChanged" } },
    ]);
  });

  it("reaches nobody without a live connection of that person", () => {
    for (const command of [
      { kind: "ChannelNotifyChanged", userId: "eve", channelId: general, setting: "all" },
      { kind: "NotificationSettingsChanged", userId: "eve" },
    ] as const) {
      assert.deepStrictEqual(applyCommand(fullRoom(), command, now).deliveries, []);
    }
    for (const command of [
      { kind: "ChannelNotifyChanged", userId: "ada", channelId: general, setting: "all" },
      { kind: "NotificationSettingsChanged", userId: "ada" },
    ] as const) {
      assert.deepStrictEqual(applyCommand(fullRoom(), command, now + day * 2).deliveries, []);
    }
  });
});

describe("an Inbox change", () => {
  it("reaches only that person's connections, and changes nothing", () => {
    const state = withSecondAda();
    const outcome = applyCommand(state, { kind: "InboxChanged", userId: "ada" }, now);
    assert.strictEqual(outcome.state, state);
    assert.deepStrictEqual(outcome.closings, []);
    assert.deepStrictEqual(outcome.deliveries, [
      { connectionId: "ada-1", notice: { _tag: "InboxChanged" } },
      { connectionId: "ada-2", notice: { _tag: "InboxChanged" } },
    ]);
  });

  it("reaches nobody without a live connection of that person", () => {
    assert.deepStrictEqual(
      applyCommand(fullRoom(), { kind: "InboxChanged", userId: "eve" }, now).deliveries,
      [],
    );
    assert.deepStrictEqual(
      applyCommand(fullRoom(), { kind: "InboxChanged", userId: "ada" }, now + day * 2).deliveries,
      [],
    );
  });
});

describe("a channel's pins", () => {
  it("reach exactly the people the channel's changed messages reach, with its count alone", () => {
    let state = fullRoom();
    for (const name of ["linus", "quinn"]) {
      state = receive(
        state,
        {
          connectionId: `${name}-1`,
          message: { _tag: "Viewing", channelId: news },
          typingAllowed: false,
        },
        now,
      ).state;
    }
    for (const [channelId, isPublic] of [
      [secret, false],
      [news, true],
      [adaAndMary, false],
    ] as const) {
      const outcome = applyCommand(
        state,
        { kind: "PinsChanged", channelId, isPublic, pinnedCount: 3 },
        now,
      );
      assert.deepStrictEqual(
        recipients(outcome, "PinsChanged"),
        recipients(applyCommand(state, edited(channelId, isPublic), now), "MessagesChanged"),
        channelId,
      );
      assert.strictEqual(outcome.state, state);
      for (const delivery of outcome.deliveries) {
        assert.deepStrictEqual(delivery.notice, { _tag: "PinsChanged", channelId, pinnedCount: 3 });
      }
    }
    // A private channel's pins reach only its people; a guest viewing a
    // public channel she is not in hears nothing of it.
    assert.deepStrictEqual(
      recipients(
        applyCommand(
          state,
          { kind: "PinsChanged", channelId: secret, isPublic: false, pinnedCount: 1 },
          now,
        ),
        "PinsChanged",
      ),
      ["ada-1", "grace-1"],
    );
    assert.notInclude(
      recipients(
        applyCommand(
          state,
          { kind: "PinsChanged", channelId: news, isPublic: true, pinnedCount: 1 },
          now,
        ),
        "PinsChanged",
      ),
      "quinn-1",
    );
  });
});

describe("a change of someone's saved items", () => {
  it("reaches only that person's connections, with their due count and reminded item", () => {
    const state = withSecondAda();
    const outcome = applyCommand(
      state,
      { kind: "SavedItemsChanged", userId: "ada", dueCount: 2, remindedItemId: "item-1" },
      now,
    );
    assert.strictEqual(outcome.state, state);
    assert.deepStrictEqual(outcome.deliveries, [
      {
        connectionId: "ada-1",
        notice: { _tag: "SavedItemsChanged", dueCount: 2, remindedItemId: "item-1" },
      },
      {
        connectionId: "ada-2",
        notice: { _tag: "SavedItemsChanged", dueCount: 2, remindedItemId: "item-1" },
      },
    ]);
    assert.deepStrictEqual(
      applyCommand(
        fullRoom(),
        { kind: "SavedItemsChanged", userId: "eve", dueCount: 0, remindedItemId: null },
        now,
      ).deliveries,
      [],
    );
  });
});

describe("a change of someone's draft", () => {
  it("reaches only that person's connections, and names nothing but the draft and its time", () => {
    const state = withSecondAda();
    const draftId = "0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f";
    const updatedAt = "2026-12-01T10:00:00.123Z";
    const outcome = applyCommand(
      state,
      { kind: "MessageDraftChanged", userId: "ada", draftId, updatedAt },
      now,
    );
    assert.strictEqual(outcome.state, state);
    const notice = {
      _tag: "MessageDraftChanged",
      draftId,
      updatedAt: DateTime.makeUnsafe(updatedAt),
    } as const;
    assert.deepStrictEqual(outcome.deliveries, [
      { connectionId: "ada-1", notice },
      { connectionId: "ada-2", notice },
    ]);
    assert.strictEqual(
      writeLiveNotice(notice),
      JSON.stringify({ _tag: "MessageDraftChanged", draftId, updatedAt }),
    );
    const ended = applyCommand(
      state,
      { kind: "MessageDraftChanged", userId: "ada", draftId, updatedAt: null },
      now,
    );
    assert.deepStrictEqual(ended.deliveries[0]?.notice, {
      _tag: "MessageDraftChanged",
      draftId,
      updatedAt: null,
    });
  });
});

describe("a change of someone's docs", () => {
  it("reaches only the connections of the people named, guests included, and changes nothing", () => {
    const state = withSecondAda();
    const outcome = applyCommand(state, { kind: "DocsChanged", userIds: ["ada", "mary"] }, now);
    assert.strictEqual(outcome.state, state);
    assert.deepStrictEqual(outcome.closings, []);
    assert.deepStrictEqual(outcome.deliveries.map((delivery) => delivery.connectionId).toSorted(), [
      "ada-1",
      "ada-2",
      "mary-1",
    ]);
    for (const delivery of outcome.deliveries) {
      assert.deepStrictEqual(delivery.notice, { _tag: "DocsChanged" });
    }
  });

  it("reaches nobody when nobody named has a live connection", () => {
    assert.deepStrictEqual(
      applyCommand(fullRoom(), { kind: "DocsChanged", userIds: [] }, now).deliveries,
      [],
    );
    assert.deepStrictEqual(
      applyCommand(fullRoom(), { kind: "DocsChanged", userIds: ["eve"] }, now).deliveries,
      [],
    );
    assert.deepStrictEqual(
      applyCommand(fullRoom(), { kind: "DocsChanged", userIds: ["ada"] }, now + day * 2).deliveries,
      [],
    );
  });
});

describe("a change of someone's Spaces", () => {
  it("reaches only the connections of the people named, and changes nothing", () => {
    const state = withSecondAda();
    const outcome = applyCommand(state, { kind: "SpacesChanged", userIds: ["ada"] }, now);
    assert.strictEqual(outcome.state, state);
    assert.deepStrictEqual(outcome.closings, []);
    assert.deepStrictEqual(outcome.deliveries.map((delivery) => delivery.connectionId).toSorted(), [
      "ada-1",
      "ada-2",
    ]);
    for (const delivery of outcome.deliveries) {
      assert.deepStrictEqual(delivery.notice, { _tag: "SpacesChanged" });
    }
  });

  it("reaches nobody when nobody named has a live connection", () => {
    assert.deepStrictEqual(
      applyCommand(fullRoom(), { kind: "SpacesChanged", userIds: [] }, now).deliveries,
      [],
    );
    assert.deepStrictEqual(
      applyCommand(fullRoom(), { kind: "SpacesChanged", userIds: ["eve"] }, now).deliveries,
      [],
    );
  });
});

describe("a change of a doc's comments", () => {
  it("reaches only the connections of the people named, with the doc's id", () => {
    const state = withSecondAda();
    const outcome = applyCommand(
      state,
      { kind: "DocCommentsChanged", docId: "doc-1", userIds: ["ada"] },
      now,
    );
    assert.strictEqual(outcome.state, state);
    assert.deepStrictEqual(outcome.closings, []);
    assert.deepStrictEqual(outcome.deliveries.map((delivery) => delivery.connectionId).toSorted(), [
      "ada-1",
      "ada-2",
    ]);
    for (const delivery of outcome.deliveries) {
      assert.deepStrictEqual(delivery.notice, { _tag: "DocCommentsChanged", docId: "doc-1" });
    }
    assert.deepStrictEqual(
      applyCommand(fullRoom(), { kind: "DocCommentsChanged", docId: "doc-1", userIds: [] }, now)
        .deliveries,
      [],
    );
  });
});

describe("a change of the workspace's custom emoji", () => {
  it("reaches every live connection, guests included, and changes nothing", () => {
    const state = fullRoom();
    const outcome = applyCommand(state, { kind: "CustomEmojiChanged" }, now);
    assert.strictEqual(outcome.state, state);
    assert.deepStrictEqual(outcome.closings, []);
    assert.deepStrictEqual(
      outcome.deliveries.map((delivery) => delivery.connectionId).toSorted(),
      [...state.connections.keys()].toSorted(),
    );
    for (const delivery of outcome.deliveries) {
      assert.deepStrictEqual(delivery.notice, { _tag: "CustomEmojiChanged" });
    }
  });
});

describe("a Slack connection change", () => {
  it("reaches every live connection in the workspace, guests included, and changes nothing", () => {
    const state = fullRoom();
    const outcome = applyCommand(state, { kind: "SlackChanged" }, now);
    assert.strictEqual(outcome.state, state);
    assert.deepStrictEqual(outcome.closings, []);
    const everyone = [...state.connections.keys()].toSorted();
    assert.deepStrictEqual(
      outcome.deliveries.map((delivery) => delivery.connectionId).toSorted(),
      everyone,
    );
    for (const delivery of outcome.deliveries) {
      assert.deepStrictEqual(delivery.notice, { _tag: "SlackChanged" });
    }
    assert.deepStrictEqual(
      applyCommand(state, { kind: "SlackChanged" }, now + day * 2).deliveries,
      [],
    );
  });

  it("passes on whether a link changed, and says nothing of it for an older Worker's command", () => {
    const state = fullRoom();
    const noticesOf = (command: Parameters<typeof applyCommand>[1]) => [
      ...new Set(
        applyCommand(state, command, now).deliveries.map((delivery) =>
          JSON.stringify(delivery.notice),
        ),
      ),
    ];
    assert.deepStrictEqual(noticesOf({ kind: "SlackChanged", linksChanged: true }), [
      JSON.stringify({ _tag: "SlackChanged", linksChanged: true }),
    ]);
    assert.deepStrictEqual(noticesOf({ kind: "SlackChanged", linksChanged: false }), [
      JSON.stringify({ _tag: "SlackChanged", linksChanged: false }),
    ]);
    // A command from a Worker before the field: the apps reload as before.
    assert.deepStrictEqual(noticesOf({ kind: "SlackChanged" }), [
      JSON.stringify({ _tag: "SlackChanged" }),
    ]);
  });
});

describe("typing", () => {
  it("reaches the other people in the channel, and not a viewer who is not in it", () => {
    let state = fullRoom();
    state = receive(
      state,
      {
        connectionId: "linus-1",
        message: { _tag: "Viewing", channelId: news },
        typingAllowed: false,
      },
      now,
    ).state;
    assert.deepStrictEqual(recipients(typing(state, "ada", secret), "Typing"), ["grace-1"]);
    assert.deepStrictEqual(recipients(typing(state, "ada", news), "Typing"), []);
    assert.deepStrictEqual(typing(state, "ada", secret).deliveries[0]?.notice, {
      _tag: "Typing",
      channelId: secret,
      userId: "ada",
      typing: true,
    });
  });

  it("is dropped from someone who is not in the channel", () => {
    const state = fullRoom();
    assert.deepStrictEqual(typing(state, "linus", secret).deliveries, []);
    assert.deepStrictEqual(typing(state, "quinn", general).deliveries, []);
  });

  it("reaches a guest only from people in their channel", () => {
    const state = fullRoom();
    assert.deepStrictEqual(recipients(typing(state, "linus", guests), "Typing"), ["mary-1"]);
    assert.deepStrictEqual(recipients(typing(state, "linus", general), "Typing"), [
      "ada-1",
      "grace-1",
    ]);
  });

  it("drops typing the rate limit holds back, true or false", () => {
    const state = fullRoom();
    for (const isTyping of [true, false]) {
      const held = receive(
        state,
        {
          connectionId: "ada-1",
          message: { _tag: "Typing", channelId: secret, typing: isTyping },
          typingAllowed: false,
        },
        now,
      );
      assert.deepStrictEqual(held.deliveries, []);
    }
    const stop = receive(
      state,
      {
        connectionId: "ada-1",
        message: { _tag: "Typing", channelId: secret, typing: false },
        typingAllowed: true,
      },
      now,
    );
    assert.deepStrictEqual(recipients(stop, "Typing"), ["grace-1"]);
  });
});

describe("typing in a thread", () => {
  const parent = "00000000-0000-4000-8000-0000000000a1";
  const threadTyping = (
    state: RoomState,
    from: string,
    channelId: string,
    options: { readonly typing?: boolean; readonly typingAllowed?: boolean } = {},
  ) =>
    receive(
      state,
      {
        connectionId: `${from}-1`,
        message: {
          _tag: "ThreadTyping",
          channelId,
          parentMessageId: parent,
          typing: options.typing ?? true,
        },
        typingAllowed: options.typingAllowed ?? true,
      },
      now,
    );

  it("reaches exactly the people channel typing reaches, as a notice of its own kind", () => {
    let state = fullRoom();
    // Linus only views #news, and Quinn, a guest, is in no channel.
    state = receive(
      state,
      {
        connectionId: "linus-1",
        message: { _tag: "Viewing", channelId: news },
        typingAllowed: false,
      },
      now,
    ).state;
    const cases = [
      ["ada", secret],
      ["ada", news],
      ["linus", guests],
      ["linus", general],
      ["mary", adaAndMary],
      ["linus", secret],
      ["quinn", general],
    ] as const;
    for (const [from, channelId] of cases) {
      const inThread = threadTyping(state, from, channelId);
      assert.deepStrictEqual(
        recipients(inThread, "ThreadTyping"),
        recipients(typing(state, from, channelId), "Typing"),
        `${from} in ${channelId}`,
      );
      // Never as channel typing, and never with presence.
      assert.deepStrictEqual(recipients(inThread, "Typing"), []);
      assert.deepStrictEqual(recipients(inThread, "Presence"), []);
      assert.strictEqual(inThread.state, state);
    }
    assert.deepStrictEqual(recipients(threadTyping(state, "linus", guests), "ThreadTyping"), [
      "mary-1",
    ]);
    assert.deepStrictEqual(threadTyping(state, "ada", secret).deliveries, [
      {
        connectionId: "grace-1",
        notice: {
          _tag: "ThreadTyping",
          channelId: secret,
          parentMessageId: parent,
          userId: "ada",
          typing: true,
        },
      },
    ]);
  });

  it("drops what the rate limit holds back, true or false", () => {
    const state = fullRoom();
    for (const isTyping of [true, false]) {
      assert.deepStrictEqual(
        threadTyping(state, "ada", secret, { typing: isTyping, typingAllowed: false }).deliveries,
        [],
      );
    }
    assert.deepStrictEqual(
      recipients(threadTyping(state, "ada", secret, { typing: false }), "ThreadTyping"),
      ["grace-1"],
    );
  });
});

describe("presence", () => {
  it("follows away and active, and reaches a guest only about people who share a channel", () => {
    const state = fullRoom();
    const away = receive(
      state,
      { connectionId: "linus-1", message: { _tag: "Away" }, typingAllowed: false },
      now,
    );
    for (const connectionId of ["ada-1", "grace-1", "mary-1"]) {
      assert.deepStrictEqual(presenceSeenBy(away, connectionId), ["linus:away"]);
    }
    assert.deepStrictEqual(presenceSeenBy(away, "quinn-1"), []);
    const back = receive(
      away.state,
      { connectionId: "linus-1", message: { _tag: "Active" }, typingAllowed: false },
      now,
    );
    assert.deepStrictEqual(presenceSeenBy(back, "ada-1"), ["linus:online"]);
    // Away again from a second connection does not make Linus away.
    const second = connect(
      back.state,
      { connection: connectionOf("linus", { connectionId: "linus-2" }), member: members.linus! },
      now,
    );
    const awayOnOne = receive(
      second.state,
      { connectionId: "linus-2", message: { _tag: "Away" }, typingAllowed: false },
      now,
    );
    assert.deepStrictEqual(presenceSeenBy(awayOnOne, "ada-1"), []);
  });

  it("says hidden, not offline, to a guest who no longer shares a channel with someone", () => {
    // Linus leaves #guests, the one channel he shared with Mary.
    const outcome = applyCommand(
      fullRoom(),
      refreshed({ ...members.linus!, channelIds: [general], readAtMicros: readAtMicros + 1 }),
      now,
    );
    assert.deepStrictEqual(presenceSeenBy(outcome, "mary-1"), ["linus:hidden"]);
    // Non-guests still see him, unchanged.
    assert.deepStrictEqual(presenceSeenBy(outcome, "ada-1"), []);
  });

  it("never tells a guest offline: they hear hidden, as a guest connecting later would know nothing", () => {
    const left = disconnect(fullRoom(), "linus-1", now);
    assert.deepStrictEqual(presenceSeenBy(left, "mary-1"), ["linus:hidden"]);
    // Non-guests still hear offline.
    assert.deepStrictEqual(presenceSeenBy(left, "ada-1"), ["linus:offline"]);
    // A guest connecting now hears nothing of Linus either: the same picture.
    const later = connect(
      disconnect(left.state, "mary-1", now).state,
      { connection: connectionOf("mary", { connectionId: "mary-2" }), member: reread("mary") },
      now,
    );
    const hello = later.deliveries[0]?.notice;
    assert.isTrue(Predicate.isTagged(hello, "Hello"));
    if (Predicate.isTagged(hello, "Hello")) {
      assert.deepStrictEqual(
        hello.people.map((person) => person.userId),
        ["mary"],
      );
    }
  });

  it("says offline when someone's last connection closes", () => {
    const outcome = disconnect(fullRoom(), "grace-1", now);
    assert.deepStrictEqual(presenceSeenBy(outcome, "ada-1"), ["grace:offline"]);
    assert.isFalse(outcome.state.members.has("grace"));
    assert.deepStrictEqual(presenceSeenBy(outcome, "mary-1"), []);
  });
});

describe("commands from the Worker", () => {
  it("closes a removed person's connections, and they get nothing after", () => {
    const outcome = applyCommand(fullRoom(), accessEndedAt(["linus"], now * 1000), now);
    assert.deepStrictEqual(outcome.closings, [
      { connectionId: "linus-1", code: liveCloseCodes.accessEnded, reason: "access ended" },
    ]);
    assert.deepStrictEqual(recipients(outcome, "MembersChanged"), [
      "ada-1",
      "grace-1",
      "mary-1",
      "quinn-1",
    ]);
    assert.deepStrictEqual(presenceSeenBy(outcome, "ada-1"), ["linus:offline"]);
    assert.deepStrictEqual(presenceSeenBy(outcome, "mary-1"), ["linus:hidden"]);
    const later = applyCommand(outcome.state, message(general, true), now);
    assert.notInclude(recipients(later, "ChannelMessage"), "linus-1");
    assert.deepStrictEqual(typing(outcome.state, "linus", general).deliveries, []);
  });

  it("closes only the connections of a session that signed out", () => {
    const state = connect(
      fullRoom(),
      {
        connection: connectionOf("ada", { connectionId: "ada-2", sessionId: "ada-laptop" }),
        member: members.ada!,
      },
      now,
    ).state;
    const outcome = applyCommand(state, { kind: "SessionEnded", sessionId: "ada-laptop" }, now);
    assert.deepStrictEqual(outcome.closings, [
      { connectionId: "ada-2", code: liveCloseCodes.sessionEnded, reason: "session ended" },
    ]);
    assert.isTrue(outcome.state.connections.has("ada-1"));
    // Ada is still online on her other connection.
    assert.deepStrictEqual(presenceSeenBy(outcome, "grace-1"), []);
  });

  it("refuses an upgrade that arrives after its session signed out", () => {
    const signedOut = applyCommand(
      fullRoom(),
      { kind: "SessionEnded", sessionId: "ada-laptop" },
      now,
    ).state;
    // The Worker checked the session before the sign-out; its upgrade comes after.
    const late = connect(
      signedOut,
      {
        connection: connectionOf("ada", { connectionId: "ada-2", sessionId: "ada-laptop" }),
        member: members.ada!,
      },
      now + 1000,
    );
    assert.deepStrictEqual(late.closings, [
      { connectionId: "ada-2", code: liveCloseCodes.sessionEnded, reason: "session ended" },
    ]);
    assert.deepStrictEqual(late.deliveries, []);
    assert.strictEqual(late.state, signedOut);
    // Another session of hers still connects.
    const other = connect(
      signedOut,
      {
        connection: connectionOf("ada", { connectionId: "ada-3", sessionId: "ada-phone" }),
        member: members.ada!,
      },
      now + 1000,
    );
    assert.deepStrictEqual(other.closings, []);
  });

  it("ignores a check that arrives after its session signed out", () => {
    // Grace has a second session open; her first signs out.
    const withSecond = connect(
      fullRoom(),
      {
        connection: connectionOf("grace", { connectionId: "grace-2", sessionId: "grace-phone" }),
        member: members.grace!,
      },
      now,
    ).state;
    const signedOut = applyCommand(
      withSecond,
      { kind: "SessionEnded", sessionId: "grace-session" },
      now,
    ).state;
    const late = check(signedOut, checkWith(newer("grace", [general])), now + 1000);
    assert.strictEqual(late.state, signedOut);
    assert.deepStrictEqual(late.deliveries, []);
    assert.deepStrictEqual(late.closings, []);
  });

  it("forgets a session that signed out after the check deadline, by the alarm", () => {
    const signedOut = applyCommand(
      emptyRoom,
      { kind: "SessionEnded", sessionId: "ada-session" },
      now,
    ).state;
    assert.strictEqual(nextAlarmAt(signedOut, now), now + checkDeadline);
    assert.strictEqual(expireAt(signedOut, now + checkDeadline - 1).state, signedOut);
    const forgotten = expireAt(signedOut, now + checkDeadline).state;
    assert.strictEqual(forgotten.endedSessions.size, 0);
    assert.isUndefined(nextAlarmAt(forgotten, now));
    const connected = connect(
      forgotten,
      {
        connection: connectionOf("ada", {
          connectedAt: now + checkDeadline,
          checkedAt: now + checkDeadline,
        }),
        member: members.ada!,
      },
      now + checkDeadline,
    );
    assert.deepStrictEqual(connected.closings, []);
  });

  it("takes newer notes for connected people only, and tells whom it names", () => {
    const maryInGeneral: RoomMember = {
      ...members.mary!,
      channelIds: [guests, general],
      readAtMicros: now * 1000,
    };
    const stranger: RoomMember = { ...members.quinn!, userId: "stranger" };
    const outcome = applyCommand(
      fullRoom(),
      {
        kind: "NotesRefreshed",
        read: { readAtMicros: now * 1000, notes: [maryInGeneral, stranger], withoutNote: [] },
        channelsChangedFor: ["mary"],
        inChannel: null,
        isPublic: false,
        membersChanged: true,
        thenMessage: null,
      },
      now,
    );
    assert.deepStrictEqual(outcome.state.members.get("mary"), maryInGeneral);
    assert.isFalse(outcome.state.members.has("stranger"));
    assert.deepStrictEqual(recipients(outcome, "ChannelsChanged"), ["mary-1"]);
    assert.strictEqual(recipients(outcome, "MembersChanged").length, 5);
    // Mary now shares general with Ada and Grace, so they appear to her.
    assert.deepStrictEqual(presenceSeenBy(outcome, "mary-1"), ["ada:online", "grace:online"]);
    assert.deepStrictEqual(
      recipients(applyCommand(outcome.state, message(general, false), now), "ChannelMessage"),
      ["ada-1", "grace-1", "linus-1", "mary-1"],
    );
  });

  it("tells everyone in a renamed channel, and the person who renamed it", () => {
    const outcome = applyCommand(
      fullRoom(),
      { kind: "ChannelsChanged", userIds: ["quinn"], inChannel: secret, isPublic: false },
      now,
    );
    assert.deepStrictEqual(recipients(outcome, "ChannelsChanged"), ["ada-1", "grace-1", "quinn-1"]);
  });

  it("tells non-guests viewing a renamed public channel, not a guest viewing it", () => {
    let state = fullRoom();
    for (const name of ["grace", "mary"]) {
      state = receive(
        state,
        {
          connectionId: `${name}-1`,
          message: { _tag: "Viewing", channelId: news },
          typingAllowed: false,
        },
        now,
      ).state;
    }
    const renamed = (isPublic: boolean) =>
      recipients(
        applyCommand(
          state,
          { kind: "ChannelsChanged", userIds: [], inChannel: news, isPublic },
          now,
        ),
        "ChannelsChanged",
      );
    assert.deepStrictEqual(renamed(true), ["ada-1", "grace-1"]);
    assert.deepStrictEqual(renamed(false), ["ada-1"]);
  });
});

describe("deadlines and the alarm", () => {
  it("closes a connection not checked within the deadline, and a check keeps one open", () => {
    let state = fullRoom();
    const halfway = now + checkDeadline / 2;
    state = check(
      state,
      { note: members.ada!, sessionId: "ada-session", sessionExpiresAt: now + 2 * day },
      halfway,
    ).state;
    // A check for another session marks nothing.
    state = check(
      state,
      { note: members.grace!, sessionId: "another-session", sessionExpiresAt: now + 2 * day },
      halfway,
    ).state;
    const atDeadline = now + checkDeadline;
    const outcome = expireAt(state, atDeadline);
    const closedWithCheckAgain = outcome.closings
      .filter((closing) => closing.code === liveCloseCodes.checkAgain)
      .map((closing) => closing.connectionId)
      .toSorted();
    assert.deepStrictEqual(closedWithCheckAgain, ["grace-1", "linus-1", "mary-1", "quinn-1"]);
    assert.deepStrictEqual([...outcome.state.connections.keys()], ["ada-1"]);
  });

  it("closes a guest when their end date passes, and a connection when its session expires", () => {
    const state = connect(
      fullRoom(),
      {
        connection: connectionOf("grace", {
          connectionId: "grace-2",
          sessionId: "short",
          sessionExpiresAt: now + 5 * 60_000,
        }),
        member: members.grace!,
      },
      now,
    ).state;
    assert.strictEqual(nextAlarmAt(state, sweptLongAfter), now + 5 * 60_000);
    const sessionEnd = expireAt(state, now + 5 * 60_000);
    assert.deepStrictEqual(sessionEnd.closings, [
      { connectionId: "grace-2", code: liveCloseCodes.sessionEnded, reason: "session ended" },
    ]);
    assert.strictEqual(nextAlarmAt(sessionEnd.state, sweptLongAfter), now + checkDeadline);
    const refreshed = check(
      sessionEnd.state,
      { note: members.mary!, sessionId: "mary-session", sessionExpiresAt: now + day },
      now + 10 * 60_000,
    ).state;
    // Mary's end date (an hour from now) comes after everyone's check deadline.
    const guestEnd = expireAt(
      check(
        refreshed,
        { note: members.ada!, sessionId: "ada-session", sessionExpiresAt: now + day },
        now + 50 * 60_000,
      ).state,
      now + hour,
    );
    assert.deepStrictEqual(
      guestEnd.closings.find((closing) => closing.connectionId === "mary-1"),
      { connectionId: "mary-1", code: liveCloseCodes.accessEnded, reason: "access ended" },
    );
    assert.isUndefined(nextAlarmAt(emptyRoom, now));
  });

  it("closes a connection already past its deadline with checkAgain, rather than reviving it", () => {
    const late = now + checkDeadline;
    const outcome = check(
      fullRoom(),
      { note: members.ada!, sessionId: "ada-session", sessionExpiresAt: now + 2 * day },
      late,
    );
    assert.deepStrictEqual(outcome.closings, [
      { connectionId: "ada-1", code: liveCloseCodes.checkAgain, reason: "check again" },
    ]);
    assert.isFalse(outcome.state.connections.has("ada-1"));
    assert.deepStrictEqual(recipients(outcome, "Hello"), []);
  });

  it("delivers nothing to a connection past its deadline, even before the alarm closes it", () => {
    const state = fullRoom();
    const late = now + checkDeadline;
    assert.isDefined(closingDue(state, state.connections.get("ada-1")!, late));
    assert.deepStrictEqual(applyCommand(state, message(general, true), late).deliveries, []);
  });
});

describe("presence when a deadline closes a connection", () => {
  it("tells the others offline when the alarm closes someone's last connection", () => {
    let state = fullRoom();
    // Everyone but Grace checks halfway; Grace's connection reaches its deadline.
    for (const name of ["ada", "linus", "mary", "quinn"]) {
      state = check(
        state,
        { note: members[name]!, sessionId: `${name}-session`, sessionExpiresAt: now + day },
        now + checkDeadline / 2,
      ).state;
    }
    const outcome = expireAt(state, now + checkDeadline);
    assert.deepStrictEqual(
      outcome.closings.map((closing) => closing.connectionId),
      ["grace-1"],
    );
    assert.deepStrictEqual(presenceSeenBy(outcome, "ada-1"), ["grace:offline"]);
    assert.deepStrictEqual(presenceSeenBy(outcome, "linus-1"), ["grace:offline"]);
    // Mary, a guest, shares no channel with Grace: she never heard of her.
    assert.deepStrictEqual(presenceSeenBy(outcome, "mary-1"), []);
  });

  it("tells the others away when an online connection expires and an away one stays", () => {
    let state = fullRoom();
    state = connect(
      state,
      {
        connection: connectionOf("grace", {
          connectionId: "grace-2",
          sessionId: "grace-laptop",
          sessionExpiresAt: now + day,
        }),
        member: members.grace!,
      },
      now,
    ).state;
    state = receive(
      state,
      { connectionId: "grace-2", message: { _tag: "Away" }, typingAllowed: false },
      now,
    ).state;
    // Grace's first connection, still online, has a session that ends soon.
    state = {
      ...state,
      connections: new Map(state.connections).set(
        "grace-1",
        connectionOf("grace", { sessionExpiresAt: now + 60_000 }),
      ),
    };
    const outcome = expireAt(state, now + 60_000);
    assert.deepStrictEqual(
      outcome.closings.map((closing) => closing.connectionId),
      ["grace-1"],
    );
    assert.deepStrictEqual(presenceSeenBy(outcome, "ada-1"), ["grace:away"]);
    assert.deepStrictEqual(presenceSeenBy(outcome, "grace-2"), ["grace:away"]);
  });
});

/** The people in the `Hello` that `connectionId` got from `outcome`, as "user:presence". */
const helloSeenBy = (outcome: RoomOutcome, connectionId: string) =>
  outcome.deliveries
    .filter((delivery) => delivery.connectionId === connectionId)
    .flatMap((delivery) =>
      Predicate.isTagged(delivery.notice, "Hello")
        ? delivery.notice.people.map((person) => `${person.userId}:${person.presence}`)
        : [],
    )
    .toSorted();

describe("a passed check", () => {
  it("sends the checked session's connections a fresh Hello, and nobody else", () => {
    const state = connect(
      fullRoom(),
      {
        connection: connectionOf("ada", { connectionId: "ada-2", sessionId: "ada-laptop" }),
        member: members.ada!,
      },
      now,
    ).state;
    const outcome = check(
      state,
      { note: members.ada!, sessionId: "ada-session", sessionExpiresAt: now + day },
      now + 1000,
    );
    assert.deepStrictEqual(recipients(outcome, "Hello"), ["ada-1"]);
    assert.deepStrictEqual(helloSeenBy(outcome, "ada-1"), [
      "ada:online",
      "grace:online",
      "linus:online",
      "mary:online",
      "quinn:online",
    ]);
  });

  it("puts right a missed offline: the Hello leaves out who has gone", () => {
    // Grace's connection closes; say Ada's app never heard "grace:offline".
    const state = disconnect(fullRoom(), "grace-1", now).state;
    const outcome = check(
      state,
      { note: members.ada!, sessionId: "ada-session", sessionExpiresAt: now + day },
      now + 1000,
    );
    assert.notInclude(helloSeenBy(outcome, "ada-1"), "grace:online");
    assert.include(helloSeenBy(outcome, "ada-1"), "linus:online");
  });

  it("puts right a missed hidden: the Hello leaves out whom a guest may no longer see", () => {
    // Linus leaves #guests; say Mary's app never heard "linus:hidden".
    const state = applyCommand(fullRoom(), refreshed(newer("linus", [general])), now).state;
    const outcome = check(
      state,
      { note: members.mary!, sessionId: "mary-session", sessionExpiresAt: now + day },
      now + 1000,
    );
    assert.deepStrictEqual(helloSeenBy(outcome, "mary-1"), ["mary:online"]);
  });
});

const older = (name: string, channelIds: ReadonlyArray<string>): RoomMember => ({
  ...members[name]!,
  channelIds,
  readAtMicros: readAtMicros - 500,
});
const newer = (name: string, channelIds: ReadonlyArray<string>): RoomMember => ({
  ...members[name]!,
  channelIds,
  readAtMicros: readAtMicros + 500,
});
const refreshed = (note: RoomMember): RoomCommand => ({
  kind: "NotesRefreshed",
  read: { readAtMicros: note.readAtMicros, notes: [note], withoutNote: [] },
  channelsChangedFor: [note.userId],
  inChannel: null,
  isPublic: false,
  membersChanged: false,
  thenMessage: null,
});
const checkWith = (note: RoomMember) => ({
  note,
  sessionId: `${note.userId}-session`,
  sessionExpiresAt: now + day,
});

describe("notes arriving out of order", () => {
  it("a check's older note never replaces a write's newer one, nor the other way", () => {
    // Grace was removed from #secret: the write's note says so.
    const removedFromSecret = newer("grace", [general]);
    const readBefore = older("grace", [general, secret]);
    const writeFirst = check(
      applyCommand(fullRoom(), refreshed(removedFromSecret), now).state,
      checkWith(readBefore),
      now,
    );
    assert.strictEqual(writeFirst.state.members.get("grace"), removedFromSecret);
    assert.deepStrictEqual(
      recipients(applyCommand(writeFirst.state, message(secret, false), now), "ChannelMessage"),
      ["ada-1"],
    );
    // The check still counts: the connection is checked at `now`.
    assert.strictEqual(writeFirst.state.connections.get("grace-1")?.checkedAt, now);
    const checkFirst = applyCommand(
      check(fullRoom(), checkWith(removedFromSecret), now).state,
      refreshed(readBefore),
      now,
    );
    assert.strictEqual(checkFirst.state.members.get("grace"), removedFromSecret);
  });

  it("a second connection's older note does not replace the newer one held", () => {
    const current = newer("linus", [general]);
    const state = applyCommand(fullRoom(), refreshed(current), now).state;
    const outcome = connect(
      state,
      {
        connection: connectionOf("linus", { connectionId: "linus-2" }),
        member: older("linus", [general, guests]),
      },
      now,
    );
    assert.strictEqual(outcome.state.members.get("linus"), current);
    assert.isTrue(outcome.state.connections.has("linus-2"));
  });

  it("closes a connect whose note was read before a removal the room remembers", () => {
    // Read after Linus's note in the room, before `newer`.
    const removed = applyCommand(
      fullRoom(),
      accessEndedAt(["linus"], readAtMicros + 100),
      now,
    ).state;
    assert.isFalse(removed.connections.has("linus-1"));
    const late = connect(
      removed,
      {
        connection: connectionOf("linus", { connectionId: "linus-2" }),
        member: older("linus", [general, guests]),
      },
      now,
    );
    assert.deepStrictEqual(late.closings, [
      { connectionId: "linus-2", code: liveCloseCodes.checkAgain, reason: "check again" },
    ]);
    assert.deepStrictEqual(late.deliveries, []);
    assert.isFalse(late.state.connections.has("linus-2"));
    assert.isFalse(late.state.members.has("linus"));
    // A check read before the removal changes nothing either.
    assert.strictEqual(check(removed, checkWith(older("linus", [general])), now).state, removed);
    // Invited again since: a note read after the removal connects.
    const invitedAgain = connect(
      removed,
      {
        connection: connectionOf("linus", { connectionId: "linus-3" }),
        member: newer("linus", [general]),
      },
      now,
    );
    assert.deepStrictEqual(invitedAgain.closings, []);
    assert.isTrue(invitedAgain.state.connections.has("linus-3"));
  });

  it("a removal older than the connection's note leaves it open", () => {
    // Linus left, was invited again and connected; the removal's notice comes last.
    const state = connect(
      disconnect(fullRoom(), "linus-1", now).state,
      {
        connection: connectionOf("linus", { connectionId: "linus-2" }),
        member: newer("linus", [general]),
      },
      now,
    ).state;
    const outcome = applyCommand(state, accessEndedAt(["linus"], readAtMicros), now);
    assert.deepStrictEqual(outcome.closings, []);
    assert.isTrue(outcome.state.connections.has("linus-2"));
  });

  it("keeps the new connection of someone the write's read found back with a note", () => {
    // Linus was removed, invited again, and reconnected, all before the
    // removal's follow-up read ran; that read finds his new note.
    const back = newer("linus", [general]);
    const reconnected = connect(
      disconnect(fullRoom(), "linus-1", now).state,
      { connection: connectionOf("linus", { connectionId: "linus-2" }), member: back },
      now,
    ).state;
    const readAfterRejoin = back.readAtMicros + 10;
    const noteAfterRejoin = { ...back, readAtMicros: readAfterRejoin };
    const outcome = applyCommand(
      reconnected,
      {
        kind: "NotesRefreshed",
        read: { readAtMicros: readAfterRejoin, notes: [noteAfterRejoin], withoutNote: [] },
        channelsChangedFor: ["linus"],
        inChannel: null,
        isPublic: false,
        membersChanged: true,
        thenMessage: null,
      },
      now,
    );
    assert.deepStrictEqual(outcome.closings, []);
    assert.isTrue(outcome.state.connections.has("linus-2"));
    assert.strictEqual(outcome.state.members.get("linus"), noteAfterRejoin);
    // No removal: only the read time of his old connection's note, from its close.
    assert.strictEqual(outcome.state.staleNotes.get("linus")?.readAtMicros, readAtMicros);
    // A connect his app read before that still gets in.
    const another = connect(
      outcome.state,
      { connection: connectionOf("linus", { connectionId: "linus-3" }), member: back },
      now,
    );
    assert.deepStrictEqual(another.closings, []);
  });

  it("gives a tie to the removal: a note read in the same microsecond is stale", () => {
    const removedAt = readAtMicros;
    // A connection whose note was read in the removal's microsecond closes.
    const outcome = applyCommand(fullRoom(), accessEndedAt(["linus"], removedAt), now);
    assert.deepStrictEqual(
      outcome.closings.map((closing) => closing.connectionId),
      ["linus-1"],
    );
    // A connect whose note was read then is refused with checkAgain.
    const late = connect(
      outcome.state,
      {
        connection: connectionOf("linus", { connectionId: "linus-2" }),
        member: { ...members.linus!, readAtMicros: removedAt },
      },
      now,
    );
    assert.deepStrictEqual(late.closings, [
      { connectionId: "linus-2", code: liveCloseCodes.checkAgain, reason: "check again" },
    ]);
    // The app reconnects; its fresh read, a microsecond later, gets in.
    const fresh = connect(
      outcome.state,
      {
        connection: connectionOf("linus", { connectionId: "linus-3" }),
        member: { ...members.linus!, readAtMicros: removedAt + 1 },
      },
      now,
    );
    assert.deepStrictEqual(fresh.closings, []);
    assert.isTrue(fresh.state.connections.has("linus-3"));
  });

  it("closes every connection when the removal's read failed, remembering only their note's read", () => {
    const outcome = applyCommand(fullRoom(), { kind: "AccessEnded", userIds: ["linus"] }, now);
    assert.deepStrictEqual(
      outcome.closings.map((closing) => closing.connectionId),
      ["linus-1"],
    );
    assert.deepStrictEqual(
      [...outcome.state.staleNotes.values()],
      [{ userId: "linus", readAtMicros, forgetAt: now + checkDeadline }],
    );
  });

  it("forgets a removal after the check deadline, by the alarm", () => {
    const removed = applyCommand(emptyRoom, accessEndedAt(["linus"], readAtMicros), now).state;
    assert.strictEqual(nextAlarmAt(removed, now), now + checkDeadline);
    assert.strictEqual(expireAt(removed, now + checkDeadline - 1).state, removed);
    const forgotten = expireAt(removed, now + checkDeadline).state;
    assert.strictEqual(forgotten.staleNotes.size, 0);
    assert.isUndefined(nextAlarmAt(forgotten, now));
  });

  it("refuses an upgrade delayed past the last close when a write's newer note came meanwhile", () => {
    // Mary's app read her note for a new upgrade, still in #guests...
    const upgradeNote = { ...members.mary!, readAtMicros: readAtMicros + 100 };
    // ...her last socket closed...
    const closed = disconnect(fullRoom(), "mary-1", now).state;
    // ...and a write removed her from #guests while she had no connection.
    const removedFromGuests = {
      ...members.mary!,
      channelIds: [],
      readAtMicros: readAtMicros + 200,
    };
    const written = applyCommand(closed, refreshed(removedFromGuests), now).state;
    assert.isFalse(written.members.has("mary"));
    // The delayed upgrade arrives: closed at once, hearing nothing.
    const late = connect(
      written,
      { connection: connectionOf("mary", { connectionId: "mary-2" }), member: upgradeNote },
      now,
    );
    assert.deepStrictEqual(late.closings, [
      { connectionId: "mary-2", code: liveCloseCodes.checkAgain, reason: "check again" },
    ]);
    assert.deepStrictEqual(late.deliveries, []);
    assert.strictEqual(late.state, written);
    // The app reconnects with a fresh read, which gets in and shares nothing with Linus.
    const fresh = connect(
      written,
      {
        connection: connectionOf("mary", { connectionId: "mary-3" }),
        member: { ...removedFromGuests, readAtMicros: readAtMicros + 300 },
      },
      now,
    );
    assert.deepStrictEqual(fresh.closings, []);
    assert.deepStrictEqual(typing(fresh.state, "linus", guests).deliveries, []);
    // Without the write, the same delayed upgrade is newer than her closed note, and gets in.
    const plain = connect(
      closed,
      { connection: connectionOf("mary", { connectionId: "mary-2" }), member: upgradeNote },
      now,
    );
    assert.deepStrictEqual(plain.closings, []);
  });

  it("refuses an upgrade read before the newer note the last connection held when it closed", () => {
    // A write removed Mary from #guests while she was connected...
    const removedFromGuests = {
      ...members.mary!,
      channelIds: [],
      readAtMicros: readAtMicros + 200,
    };
    const written = applyCommand(fullRoom(), refreshed(removedFromGuests), now).state;
    // ...her last socket closed...
    const closed = disconnect(written, "mary-1", now).state;
    assert.strictEqual(closed.staleNotes.get("mary")?.readAtMicros, readAtMicros + 200);
    // ...and an upgrade read before the write arrives.
    const late = connect(
      closed,
      {
        connection: connectionOf("mary", { connectionId: "mary-2" }),
        member: { ...members.mary!, readAtMicros: readAtMicros + 100 },
      },
      now,
    );
    assert.deepStrictEqual(
      late.closings.map((closing) => closing.code),
      [liveCloseCodes.checkAgain],
    );
    assert.deepStrictEqual(late.deliveries, []);
    // The read time is forgotten at the check deadline.
    assert.strictEqual(expireAt(closed, now + checkDeadline).state.staleNotes.has("mary"), false);
  });
});

describe("a channel's people changing", () => {
  it("tells the person named and everyone in the channel, as the newer notes say", () => {
    // Grace leaves #secret: she and Ada, still in it, reload.
    const outcome = applyCommand(
      fullRoom(),
      {
        kind: "NotesRefreshed",
        read: {
          readAtMicros: now * 1000,
          notes: [{ ...members.grace!, channelIds: [general], readAtMicros: now * 1000 }],
          withoutNote: [],
        },
        channelsChangedFor: ["grace"],
        inChannel: secret,
        isPublic: false,
        membersChanged: false,
        thenMessage: null,
      },
      now,
    );
    assert.deepStrictEqual(recipients(outcome, "ChannelsChanged"), ["ada-1", "grace-1"]);
  });

  it("tells non-guests viewing a public channel whose people changed, not a guest viewing it", () => {
    let state = fullRoom();
    for (const name of ["grace", "mary"]) {
      state = receive(
        state,
        {
          connectionId: `${name}-1`,
          message: { _tag: "Viewing", channelId: news },
          typingAllowed: false,
        },
        now,
      ).state;
    }
    // Linus joins #news: he and Ada, in it, reload; so does Grace, viewing it.
    const joined = (isPublic: boolean) =>
      recipients(
        applyCommand(
          state,
          {
            kind: "NotesRefreshed",
            read: {
              readAtMicros: now * 1000,
              notes: [
                {
                  ...members.linus!,
                  channelIds: [general, guests, news],
                  readAtMicros: now * 1000,
                },
              ],
              withoutNote: [],
            },
            channelsChangedFor: ["linus"],
            inChannel: news,
            isPublic,
            membersChanged: false,
            thenMessage: null,
          },
          now,
        ),
        "ChannelsChanged",
      );
    assert.deepStrictEqual(joined(true), ["ada-1", "grace-1", "linus-1"]);
    // A private channel never reaches anyone outside it.
    assert.deepStrictEqual(joined(false), ["ada-1", "linus-1"]);
  });
});

describe("connections per person", () => {
  it(`closes the one checked longest ago past ${maxConnectionsPerPerson}, with its own code`, () => {
    let state = fullRoom();
    for (let index = 2; index <= maxConnectionsPerPerson; index += 1) {
      state = connect(
        state,
        {
          connection: connectionOf("ada", { connectionId: `ada-${index}`, checkedAt: now + index }),
          member: members.ada!,
        },
        now + index,
      ).state;
    }
    assert.strictEqual(
      [...state.connections.values()].filter((connection) => connection.userId === "ada").length,
      maxConnectionsPerPerson,
    );
    const outcome = connect(
      state,
      {
        connection: connectionOf("ada", { connectionId: "ada-new", checkedAt: now + 100 }),
        member: members.ada!,
      },
      now + 100,
    );
    assert.deepStrictEqual(outcome.closings, [
      {
        connectionId: "ada-1",
        code: liveCloseCodes.tooManyConnections,
        reason: "too many connections",
      },
    ]);
    assert.isTrue(outcome.state.connections.has("ada-new"));
    assert.isFalse(outcome.state.connections.has("ada-1"));
    // Ada is still online: nobody hears a change.
    assert.deepStrictEqual(recipients(outcome, "Presence"), []);
  });

  it("makes room with a connection past its deadline before a healthy one", () => {
    let state = fullRoom();
    for (let index = 2; index <= maxConnectionsPerPerson; index += 1) {
      state = connect(
        state,
        {
          connection: connectionOf("ada", {
            connectionId: `ada-${index}`,
            checkedAt: now + index,
            // The last one's session has ended: it is due to close.
            sessionExpiresAt: index === maxConnectionsPerPerson ? now + 50 : now + day,
          }),
          member: members.ada!,
        },
        now + index,
      ).state;
    }
    const outcome = connect(
      state,
      { connection: connectionOf("ada", { connectionId: "ada-new" }), member: members.ada! },
      now + 100,
    );
    assert.deepStrictEqual(
      outcome.closings.map((closing) => closing.connectionId),
      [`ada-${maxConnectionsPerPerson}`],
    );
    assert.isTrue(outcome.state.connections.has("ada-1"));
  });

  describe("some of which stopped pinging", () => {
    const opensAt = now + 100_000;
    /** `count` connections of Ada's, checked in the order of their number, all heard from at `opensAt`. */
    const adaWith = (count: number) => {
      let state = fullRoom();
      for (let index = 2; index <= count; index += 1) {
        const connection = connectionOf("ada", {
          connectionId: `ada-${index}`,
          checkedAt: now + index,
        });
        state = connect(state, { connection, member: members.ada! }, now + index).state;
      }
      const pings = new Map([...state.connections.keys()].map((id) => [id, opensAt] as const));
      return { state, pings };
    };
    const open = (state: RoomState, pings: ReadonlyMap<string, number>) =>
      connect(
        state,
        {
          connection: connectionOf("ada", { connectionId: "ada-new", checkedAt: opensAt }),
          member: members.ada!,
        },
        opensAt,
        pings,
      );

    it("closes the one silent longest instead of a live idle one, and lets it come back", () => {
      const { state, pings } = adaWith(maxConnectionsPerPerson);
      pings.set("ada-4", opensAt - silentAtLimitMilliseconds - 1);
      pings.set("ada-7", opensAt - silentAtLimitMilliseconds - 2);
      const outcome = open(state, pings);
      assert.deepStrictEqual(outcome.closings, [
        { connectionId: "ada-7", code: liveCloseCodes.checkAgain, reason: "no heartbeat" },
      ]);
      // Ada's idle computer, checked longest ago, stays.
      assert.isTrue(outcome.state.connections.has("ada-1"));
    });

    it("counts one that has not pinged yet from when it opened", () => {
      const { state, pings } = adaWith(maxConnectionsPerPerson);
      pings.delete("ada-5");
      assert.deepStrictEqual(
        open(state, pings).closings.map((closing) => closing.connectionId),
        ["ada-5"],
      );
    });

    it("keeps the order by check while every silence is still normal", () => {
      const { state, pings } = adaWith(maxConnectionsPerPerson);
      pings.set("ada-7", opensAt - silentAtLimitMilliseconds);
      assert.deepStrictEqual(open(state, pings).closings, [
        {
          connectionId: "ada-1",
          code: liveCloseCodes.tooManyConnections,
          reason: "too many connections",
        },
      ]);
    });

    it("closes nothing below the limit", () => {
      const { state, pings } = adaWith(maxConnectionsPerPerson - 1);
      pings.set("ada-7", now);
      assert.deepStrictEqual(open(state, pings).closings, []);
    });

    it("never closes another person's", () => {
      const { state, pings } = adaWith(maxConnectionsPerPerson);
      for (const id of ["grace-1", "linus-1", "mary-1", "quinn-1"]) pings.set(id, now);
      pings.set("ada-7", opensAt - silentAtLimitMilliseconds - 1);
      assert.deepStrictEqual(
        open(state, pings).closings.map((closing) => closing.connectionId),
        ["ada-7"],
      );
    });
  });

  it("tells the others only about the person who changed", () => {
    const away = receive(
      fullRoom(),
      { connectionId: "ada-1", message: { _tag: "Away" }, typingAllowed: false },
      now,
    );
    for (const delivery of away.deliveries) {
      assert.isTrue(
        Predicate.isTagged(delivery.notice, "Presence") && delivery.notice.userId === "ada",
      );
    }
  });
});

const stored = (entries: ReadonlyArray<readonly [string, unknown]>) => new Map(entries);

describe("a conversation", () => {
  it("routes its messages, typing and list changes to its people only", () => {
    const state = fullRoom();
    const sent = applyCommand(state, message(adaAndMary, false), now);
    assert.deepStrictEqual(recipients(sent, "ChannelMessage"), ["ada-1", "mary-1"]);
    assert.deepStrictEqual(recipients(typing(state, "mary", adaAndMary), "Typing"), ["ada-1"]);
    assert.deepStrictEqual(typing(state, "linus", adaAndMary).deliveries, []);
    const changed = applyCommand(
      state,
      { kind: "ChannelsChanged", userIds: [], inChannel: adaAndMary, isPublic: false },
      now,
    );
    assert.deepStrictEqual(recipients(changed, "ChannelsChanged"), ["ada-1", "mary-1"]);
  });

  it("never lets a guest hear presence about someone they share only a conversation with", () => {
    const state = fullRoom();
    const reconnected = connect(
      disconnect(state, "mary-1", now).state,
      { connection: connectionOf("mary"), member: reread("mary") },
      now,
    );
    const hello = reconnected.deliveries[0]?.notice;
    assert.isTrue(Predicate.isTagged(hello, "Hello"));
    if (Predicate.isTagged(hello, "Hello")) {
      assert.notInclude(
        hello.people.map((person) => person.userId),
        "ada",
      );
    }
    const away = receive(
      state,
      { connectionId: "ada-1", message: { _tag: "Away" }, typingAllowed: false },
      now,
    );
    assert.deepStrictEqual(presenceSeenBy(away, "mary-1"), []);
    // A new conversation in Mary's note changes nothing she hears about presence.
    const withNewConversation = applyCommand(
      state,
      {
        kind: "NotesRefreshed",
        read: {
          readAtMicros: now * 1000,
          notes: [{ ...reread("mary"), conversationIds: [adaAndMary, secret] }],
          withoutNote: [],
        },
        channelsChangedFor: ["mary"],
        inChannel: null,
        isPublic: false,
        membersChanged: false,
        thenMessage: null,
      },
      now,
    );
    assert.deepStrictEqual(presenceSeenBy(withNewConversation, "mary-1"), []);
    assert.deepStrictEqual(recipients(withNewConversation, "ChannelsChanged"), ["mary-1"]);
  });

  it("routes a first entry carried with the notes to someone whose held note did not name it", () => {
    const adaAndLinus = "00000000-0000-4000-8000-000000000006";
    const state = fullRoom();
    // Told alone with the notes still held, the message misses Linus.
    assert.notInclude(
      recipients(applyCommand(state, message(adaAndLinus, false), now), "ChannelMessage"),
      "linus-1",
    );
    const firstEntry = applyCommand(
      state,
      {
        kind: "NotesRefreshed",
        read: {
          readAtMicros: now * 1000,
          notes: [
            { ...reread("ada"), conversationIds: [adaAndMary, adaAndLinus] },
            { ...reread("linus"), conversationIds: [adaAndLinus] },
          ],
          withoutNote: [],
        },
        channelsChangedFor: ["ada", "linus"],
        inChannel: null,
        isPublic: false,
        membersChanged: false,
        thenMessage: {
          channelId: adaAndLinus,
          sequence: 1,
          isPublic: false,
          sent: { authorUserId: "ada", inMainList: true, mentions: null },
        },
      },
      now,
    );
    assert.deepStrictEqual(recipients(firstEntry, "ChannelMessage"), ["ada-1", "linus-1"]);
    assert.deepStrictEqual(
      firstEntry.deliveries.filter((delivery) => delivery.connectionId === "linus-1"),
      [
        { connectionId: "linus-1", notice: { _tag: "ChannelsChanged" } },
        {
          connectionId: "linus-1",
          notice: {
            _tag: "ChannelMessage",
            channelId: adaAndLinus,
            sequence: 1,
            authorUserId: "ada",
            inMainList: true,
          },
        },
      ],
    );
  });

  it("routes a first entry by the held notes, and asks its people to reload, when the read failed", () => {
    const state = fullRoom();
    const firstEntry = applyCommand(
      state,
      {
        kind: "NotesRefreshed",
        read: null,
        channelsChangedFor: ["ada", "mary"],
        inChannel: null,
        isPublic: false,
        membersChanged: false,
        thenMessage: { channelId: adaAndMary, sequence: 1, isPublic: false, sent: null },
      },
      now,
    );
    assert.strictEqual(firstEntry.state, state);
    assert.deepStrictEqual(recipients(firstEntry, "ChannelsChanged"), ["ada-1", "mary-1"]);
    assert.deepStrictEqual(recipients(firstEntry, "ChannelMessage"), ["ada-1", "mary-1"]);
  });

  it("reads a note stored before conversations existed as one with none", () => {
    const { conversationIds: _, ...olderNote } = members.linus!;
    const rebuilt = rebuildRoom([connectionOf("linus")], stored([["member:linus", olderNote]]));
    assert.deepStrictEqual(rebuilt.state.members.get("linus"), {
      ...members.linus!,
      conversationIds: [],
    });
    assert.deepStrictEqual(rebuilt.socketsToClose, []);
  });
});

describe("waking from hibernation", () => {
  it("rebuilds the state from the attachments and the stored notes and stale-notes times", () => {
    const ada = connectionOf("ada");
    const grace = connectionOf("grace");
    const stale = { userId: "linus", readAtMicros, forgetAt: now + checkDeadline };
    const ended = { sessionId: "ada-laptop", forgetAt: now + checkDeadline };
    const rebuilt = rebuildRoom(
      [ada, undefined, grace, connectionOf("quinn")],
      stored([
        ["member:ada", members.ada],
        ["member:grace", members.grace],
        // Nobody connected: deleted.
        ["member:mary", members.mary],
        // Unreadable, or under another person's key: deleted.
        ["member:linus", { userId: "linus", role: "boss" }],
        ["member:someone", members.grace],
        ["stale-notes:linus", stale],
        ["stale-notes:broken", "not a time"],
        ["session-ended:ada-laptop", ended],
        ["session-ended:other", ended],
      ]),
    );
    assert.deepStrictEqual([...rebuilt.state.connections.keys()], ["ada-1", "grace-1"]);
    assert.deepStrictEqual(rebuilt.state.members.get("ada"), members.ada);
    assert.deepStrictEqual([...rebuilt.state.members.keys()].toSorted(), ["ada", "grace"]);
    assert.deepStrictEqual(rebuilt.state.staleNotes.get("linus"), stale);
    assert.deepStrictEqual([...rebuilt.state.endedSessions.values()], [ended]);
    // The unreadable attachment, and Quinn, whose note is missing.
    assert.deepStrictEqual(rebuilt.socketsToClose, [1, 3]);
    assert.deepStrictEqual(rebuilt.staleKeys.toSorted(), [
      "member:linus",
      "member:mary",
      "member:someone",
      "session-ended:other",
      "stale-notes:broken",
    ]);
  });

  it("rebuilds an empty room from nothing", () => {
    const rebuilt = rebuildRoom([], new Map());
    assert.deepStrictEqual(rebuilt.state, emptyRoom);
    assert.deepStrictEqual(rebuilt.socketsToClose, []);
    assert.deepStrictEqual(rebuilt.staleKeys, []);
  });
});

describe("connections whose app stopped pinging", () => {
  it("are silent past three heartbeats, counted from the last ping or the connect", () => {
    const state = fullRoom();
    const pings = new Map([
      ["ada-1", now + 60_000],
      ["grace-1", now + 1000],
    ]);
    const at = now + heartbeatSilenceMilliseconds + 2000;
    // Ada pinged recently; Grace and everyone who never pinged did not.
    assert.deepStrictEqual(
      silentConnections(state, pings, at)
        .map((closing) => closing.connectionId)
        .toSorted(),
      ["grace-1", "linus-1", "mary-1", "quinn-1"],
    );
    assert.deepStrictEqual(silentConnections(state, pings, now + heartbeatSilenceMilliseconds), []);
    const outcome = expire(state, pings, at);
    assert.deepStrictEqual(
      outcome.closings.find((closing) => closing.connectionId === "grace-1"),
      {
        connectionId: "grace-1",
        code: liveCloseCodes.checkAgain,
        reason: "no heartbeat",
      },
    );
    assert.deepStrictEqual([...outcome.state.connections.keys()], ["ada-1"]);
    // The others hear that Grace went offline.
    assert.deepStrictEqual(presenceSeenBy(outcome, "ada-1"), [
      "grace:offline",
      "linus:offline",
      "mary:offline",
      "quinn:offline",
    ]);
  });

  it("are looked for at least every sweep interval while the room holds a connection", () => {
    const state = fullRoom();
    assert.strictEqual(nextAlarmAt(state, now), now + sweepIntervalMilliseconds);
    // An earlier deadline still comes first.
    const removed = applyCommand(emptyRoom, accessEndedAt(["linus"], readAtMicros), now).state;
    assert.strictEqual(nextAlarmAt(removed, now - day), now + checkDeadline);
  });
});

describe("what survives hibernation", () => {
  it("writes what changed, and a rebuild from the writes gives the same state", () => {
    const storage = new Map<string, unknown>();
    const attachments = new Map<string, RoomConnection>();
    /** Applies the writes from `before` to `after`, as `Room.ts` does. */
    const apply = (before: RoomState, after: RoomState) => {
      const writes = stateWrites(before, after);
      for (const { key, value } of writes.put) storage.set(key, value);
      for (const key of writes.delete) storage.delete(key);
      for (const connection of writes.attachments) {
        attachments.set(connection.connectionId, connection);
      }
      // A closed connection's socket, and its attachment, are gone.
      for (const connectionId of attachments.keys()) {
        if (!after.connections.has(connectionId)) attachments.delete(connectionId);
      }
      return writes;
    };
    let state = emptyRoom;
    const steps: Array<(current: RoomState) => RoomState> = [
      () => fullRoom(),
      (current) =>
        receive(
          current,
          { connectionId: "ada-1", message: { _tag: "Away" }, typingAllowed: false },
          now,
        ).state,
      (current) => applyCommand(current, refreshed(newer("grace", [general])), now).state,
      (current) => applyCommand(current, accessEndedAt(["linus"], readAtMicros + 1000), now).state,
      (current) => disconnect(current, "quinn-1", now).state,
      // A write's newer note for Quinn, who has no connection now.
      (current) => applyCommand(current, refreshed(newer("quinn", [general])), now).state,
      (current) =>
        applyCommand(current, { kind: "SessionEnded", sessionId: "mary-session" }, now).state,
      (current) => expireAt(current, now + checkDeadline - 1).state,
    ];
    for (const step of steps) {
      const next = step(state);
      apply(state, next);
      state = next;
      const rebuilt = rebuildRoom([...attachments.values()], storage);
      assert.deepStrictEqual(rebuilt.state, state);
      assert.deepStrictEqual(rebuilt.socketsToClose, []);
      assert.deepStrictEqual(rebuilt.staleKeys, []);
    }
    // Nothing changed: nothing to write.
    assert.deepStrictEqual(apply(state, state), { put: [], delete: [], attachments: [] });
    // Only Ada's attachment changes when she comes back.
    const back = receive(
      state,
      { connectionId: "ada-1", message: { _tag: "Active" }, typingAllowed: false },
      now,
    ).state;
    const writes = stateWrites(state, back);
    assert.deepStrictEqual(writes.put, []);
    assert.deepStrictEqual(
      writes.attachments.map((connection) => connection.connectionId),
      ["ada-1"],
    );
  });
});

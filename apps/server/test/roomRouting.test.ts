import { assert, describe, it } from "@effect/vitest";
import { Predicate } from "effect";
import {
  type LiveNotice,
  liveCheckDeadlineSeconds,
  liveClientMessageLimit,
  liveCloseCodes,
  writeLiveClientMessage,
} from "@zeke/shared";
import {
  admitTyping,
  applyCommand,
  check,
  closingDue,
  connect,
  disconnect,
  emptyRoom,
  expire,
  maxConnectionsPerPerson,
  messageText,
  nextAlarmAt,
  readClientMessage,
  rebuildRoom,
  receive,
  type RoomCommand,
  type RoomConnection,
  type RoomMember,
  type RoomOutcome,
  type RoomState,
  typingForwardIntervalMilliseconds,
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
 */

const now = 1_800_000_000_000;
const hour = 60 * 60_000;
const day = 24 * hour;
const checkDeadline = liveCheckDeadlineSeconds * 1000;

const general = "00000000-0000-4000-8000-000000000001";
const secret = "00000000-0000-4000-8000-000000000002";
const news = "00000000-0000-4000-8000-000000000003";
const guests = "00000000-0000-4000-8000-000000000004";

/** When the Worker read the notes below, by Postgres' clock: a second before `now`. */
const readAt = now - 1000;

const members: Record<string, RoomMember> = {
  ada: {
    userId: "ada",
    role: "owner",
    accessEndsAt: null,
    channelIds: [general, secret, news],
    readAt,
  },
  grace: {
    userId: "grace",
    role: "admin",
    accessEndsAt: null,
    channelIds: [general, secret],
    readAt,
  },
  linus: {
    userId: "linus",
    role: "member",
    accessEndsAt: null,
    channelIds: [general, guests],
    readAt,
  },
  mary: { userId: "mary", role: "guest", accessEndsAt: now + hour, channelIds: [guests], readAt },
  quinn: { userId: "quinn", role: "guest", accessEndsAt: null, channelIds: [], readAt },
};

/** `name`'s connection, opened at `now` with session `<name>-session`. */
const connectionOf = (name: string, overrides: Partial<RoomConnection> = {}): RoomConnection => ({
  connectionId: `${name}-1`,
  userId: name,
  sessionId: `${name}-session`,
  sessionExpiresAt: now + day,
  checkedAt: now,
  viewing: null,
  presence: "online",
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

const message = (channelId: string, isPublic: boolean): RoomCommand => ({
  kind: "ChannelMessage",
  channelId,
  sequence: 7,
  isPublic,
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
      },
    });
    assert.deepStrictEqual(presenceSeenBy(outcome, "grace-1"), ["ada:online"]);
  });

  it("tells a guest only about people who share a channel with them", () => {
    const state = fullRoom();
    const reconnected = connect(
      disconnect(state, "mary-1", now).state,
      { connection: connectionOf("mary"), member: members.mary! },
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

  it("drops a typing:true over the rate limit, but always lets typing:false through", () => {
    const state = fullRoom();
    const over = receive(
      state,
      {
        connectionId: "ada-1",
        message: { _tag: "Typing", channelId: secret, typing: true },
        typingAllowed: false,
      },
      now,
    );
    assert.deepStrictEqual(over.deliveries, []);
    const stop = receive(
      state,
      {
        connectionId: "ada-1",
        message: { _tag: "Typing", channelId: secret, typing: false },
        typingAllowed: false,
      },
      now,
    );
    assert.deepStrictEqual(recipients(stop, "Typing"), ["grace-1"]);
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

  it("says offline when someone's last connection closes", () => {
    const outcome = disconnect(fullRoom(), "grace-1", now);
    assert.deepStrictEqual(presenceSeenBy(outcome, "ada-1"), ["grace:offline"]);
    assert.isFalse(outcome.state.members.has("grace"));
    assert.deepStrictEqual(presenceSeenBy(outcome, "mary-1"), []);
  });
});

describe("commands from the Worker", () => {
  it("closes a removed person's connections, and they get nothing after", () => {
    const outcome = applyCommand(
      fullRoom(),
      { kind: "AccessEnded", userIds: ["linus"], readAt: now },
      now,
    );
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
    assert.deepStrictEqual(presenceSeenBy(outcome, "mary-1"), ["linus:offline"]);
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

  it("takes newer notes for connected people only, and tells whom it names", () => {
    const maryInGeneral: RoomMember = {
      ...members.mary!,
      channelIds: [guests, general],
      readAt: now,
    };
    const stranger: RoomMember = { ...members.quinn!, userId: "stranger" };
    const outcome = applyCommand(
      fullRoom(),
      {
        kind: "NotesRefreshed",
        notes: [maryInGeneral, stranger],
        channelsChangedFor: ["mary"],
        inChannel: null,
        membersChanged: true,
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
      { kind: "ChannelsChanged", userIds: ["quinn"], inChannel: secret },
      now,
    );
    assert.deepStrictEqual(recipients(outcome, "ChannelsChanged"), ["ada-1", "grace-1", "quinn-1"]);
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
    const outcome = expire(state, atDeadline);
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
    assert.strictEqual(nextAlarmAt(state), now + 5 * 60_000);
    const sessionEnd = expire(state, now + 5 * 60_000);
    assert.deepStrictEqual(sessionEnd.closings, [
      { connectionId: "grace-2", code: liveCloseCodes.sessionEnded, reason: "session ended" },
    ]);
    assert.strictEqual(nextAlarmAt(sessionEnd.state), now + checkDeadline);
    const refreshed = check(
      sessionEnd.state,
      { note: members.mary!, sessionId: "mary-session", sessionExpiresAt: now + day },
      now + 10 * 60_000,
    ).state;
    // Mary's end date (an hour from now) comes after everyone's check deadline.
    const guestEnd = expire(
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
    assert.isUndefined(nextAlarmAt(emptyRoom));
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
    const outcome = expire(state, now + checkDeadline);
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
    const outcome = expire(state, now + 60_000);
    assert.deepStrictEqual(
      outcome.closings.map((closing) => closing.connectionId),
      ["grace-1"],
    );
    assert.deepStrictEqual(presenceSeenBy(outcome, "ada-1"), ["grace:away"]);
    assert.deepStrictEqual(presenceSeenBy(outcome, "grace-2"), ["grace:away"]);
  });
});

const older = (name: string, channelIds: ReadonlyArray<string>): RoomMember => ({
  ...members[name]!,
  channelIds,
  readAt: readAt - 500,
});
const newer = (name: string, channelIds: ReadonlyArray<string>): RoomMember => ({
  ...members[name]!,
  channelIds,
  readAt: readAt + 500,
});
const refreshed = (note: RoomMember): RoomCommand => ({
  kind: "NotesRefreshed",
  notes: [note],
  channelsChangedFor: [note.userId],
  inChannel: null,
  membersChanged: false,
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
      { kind: "AccessEnded", userIds: ["linus"], readAt: readAt + 100 },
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
    const outcome = applyCommand(state, { kind: "AccessEnded", userIds: ["linus"], readAt }, now);
    assert.deepStrictEqual(outcome.closings, []);
    assert.isTrue(outcome.state.connections.has("linus-2"));
  });

  it("closes every connection when the removal's read failed, and remembers nothing", () => {
    const outcome = applyCommand(
      fullRoom(),
      { kind: "AccessEnded", userIds: ["linus"], readAt: null },
      now,
    );
    assert.deepStrictEqual(
      outcome.closings.map((closing) => closing.connectionId),
      ["linus-1"],
    );
    assert.strictEqual(outcome.state.removals.size, 0);
  });

  it("forgets a removal after the check deadline, by the alarm", () => {
    const removed = applyCommand(
      emptyRoom,
      { kind: "AccessEnded", userIds: ["linus"], readAt },
      now,
    ).state;
    assert.strictEqual(nextAlarmAt(removed), now + checkDeadline);
    assert.strictEqual(expire(removed, now + checkDeadline - 1).state, removed);
    const forgotten = expire(removed, now + checkDeadline).state;
    assert.strictEqual(forgotten.removals.size, 0);
    assert.isUndefined(nextAlarmAt(forgotten));
  });
});

describe("a channel's people changing", () => {
  it("tells the person named and everyone in the channel, as the newer notes say", () => {
    // Grace leaves #secret: she and Ada, still in it, reload.
    const outcome = applyCommand(
      fullRoom(),
      {
        kind: "NotesRefreshed",
        notes: [{ ...members.grace!, channelIds: [general], readAt: now }],
        channelsChangedFor: ["grace"],
        inChannel: secret,
        membersChanged: false,
      },
      now,
    );
    assert.deepStrictEqual(recipients(outcome, "ChannelsChanged"), ["ada-1", "grace-1"]);
  });
});

describe("connections per person", () => {
  it(`closes the one checked longest ago past ${maxConnectionsPerPerson}`, () => {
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
        code: liveCloseCodes.policyViolation,
        reason: "too many connections",
      },
    ]);
    assert.isTrue(outcome.state.connections.has("ada-new"));
    assert.isFalse(outcome.state.connections.has("ada-1"));
    // Ada is still online: nobody hears a change.
    assert.deepStrictEqual(recipients(outcome, "Presence"), []);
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

describe("waking from hibernation", () => {
  it("rebuilds the state from the attachments and the stored notes and removals", () => {
    const ada = connectionOf("ada");
    const grace = connectionOf("grace");
    const removal = { userId: "linus", readAt, forgetAt: now + checkDeadline };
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
        ["removed:linus", removal],
        ["removed:broken", "not a removal"],
      ]),
    );
    assert.deepStrictEqual([...rebuilt.state.connections.keys()], ["ada-1", "grace-1"]);
    assert.deepStrictEqual(rebuilt.state.members.get("ada"), members.ada);
    assert.deepStrictEqual([...rebuilt.state.members.keys()].toSorted(), ["ada", "grace"]);
    assert.deepStrictEqual(rebuilt.state.removals.get("linus"), removal);
    // The unreadable attachment, and Quinn, whose note is missing.
    assert.deepStrictEqual(rebuilt.socketsToClose, [1, 3]);
    assert.deepStrictEqual(rebuilt.staleKeys.toSorted(), [
      "member:linus",
      "member:mary",
      "member:someone",
      "removed:broken",
    ]);
  });

  it("rebuilds an empty room from nothing", () => {
    const rebuilt = rebuildRoom([], new Map());
    assert.deepStrictEqual(rebuilt.state, emptyRoom);
    assert.deepStrictEqual(rebuilt.socketsToClose, []);
    assert.deepStrictEqual(rebuilt.staleKeys, []);
  });
});

describe("messages from an app", () => {
  const raw = writeLiveClientMessage({ _tag: "Typing", channelId: general, typing: true });

  it(`allows ${liveClientMessageLimit} messages per window and closes on the next`, () => {
    let limiter: Parameters<typeof readClientMessage>[0];
    for (let index = 0; index < liveClientMessageLimit; index += 1) {
      const read = readClientMessage(limiter, writeLiveClientMessage({ _tag: "Active" }), now);
      assert.strictEqual(read.verdict.kind, "receive");
      limiter = read.limiter;
    }
    assert.strictEqual(readClientMessage(limiter, raw, now + 1).verdict.kind, "close");
    // A new window starts afresh.
    assert.strictEqual(readClientMessage(limiter, raw, now + 10_000).verdict.kind, "receive");
  });

  it("closes on binary, too long or garbage, and ignores a kind it does not know", () => {
    assert.strictEqual(readClientMessage(undefined, new ArrayBuffer(4), now).verdict.kind, "close");
    assert.strictEqual(readClientMessage(undefined, "x".repeat(1025), now).verdict.kind, "close");
    assert.strictEqual(readClientMessage(undefined, "not json", now).verdict.kind, "close");
    assert.strictEqual(
      readClientMessage(undefined, JSON.stringify({ _tag: "Wave" }), now).verdict.kind,
      "ignore",
    );
    // 400 characters of 3 bytes each are over 1 KiB, 300 are not.
    assert.isUndefined(messageText("€".repeat(400)));
    assert.strictEqual(messageText("€".repeat(300)), "€".repeat(300));
  });

  it("forwards typing:true at most once per interval per channel; typing:false resets it", () => {
    const first = readClientMessage(undefined, raw, now);
    assert.deepStrictEqual(first.verdict, {
      kind: "receive",
      message: { _tag: "Typing", channelId: general, typing: true },
      typingAllowed: true,
    });
    const again = readClientMessage(first.limiter, raw, now + 500);
    assert.isTrue(again.verdict.kind === "receive" && !again.verdict.typingAllowed);
    const otherChannel = admitTyping(again.limiter, { channelId: secret, typing: true }, now + 600);
    assert.isTrue(otherChannel.allowed);
    const stop = admitTyping(
      otherChannel.limiter,
      { channelId: general, typing: false },
      now + 700,
    );
    assert.isTrue(stop.allowed);
    assert.isTrue(
      admitTyping(stop.limiter, { channelId: general, typing: true }, now + 800).allowed,
    );
    assert.isTrue(
      admitTyping(
        again.limiter,
        { channelId: general, typing: true },
        now + typingForwardIntervalMilliseconds,
      ).allowed,
    );
  });
});

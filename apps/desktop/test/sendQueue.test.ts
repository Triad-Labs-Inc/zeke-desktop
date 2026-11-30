import {
  ChannelNameTaken,
  ChannelNotFound,
  ConversationPersonGone,
  InvalidWorkspaceRequest,
  MemberNotFound,
  MessageNotFound,
  ReplyNotAllowed,
  NotSignedIn,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
  FileNotFound,
  FileNotReady,
} from "@zeke/shared";
import { maxUnsentPerAccount, maxUnsentPerChannel } from "@zeke/shared/unsentMessages";
import { describe, expect, it } from "vitest";
import type { UnsentMessage } from "../src/main/cache/unsentMessages.ts";
import {
  canDeleteUnsent,
  channelsWaiting,
  classifySendFailure,
  followRefusals,
  goneNotice,
  goneRowsOf,
  notSentListingOf,
  nextToSend,
  notGoneCountIn,
  noTokenDoubts,
  probeChannel,
  problemSentences,
  queueFull,
  refusedOnSend,
  showsInMainList,
  unsentRepliesCountsOf,
  recentSuccessWindow,
  sendQueueStatusOf,
  sendRetryPause,
  succeededRecently,
  tokenWorked,
  unexpectedAnswerCounts,
  unsentCountsOf,
  unsentRowsFor,
} from "../src/main/messages/sendQueue.ts";
import {
  RequestNotEncoded,
  type SendMessageFailure,
  ServerUnreachable,
} from "../src/main/ServerApi.ts";

/** The rules of sending as pure functions (`sendQueue.ts`), case by case. */

const key = (channelId: string) => ({ accountId: "ada", workspaceId: "engine", channelId });

const unsent = (
  index: number,
  channelId = "general",
  extra: Partial<UnsentMessage> = {},
): UnsentMessage => ({
  ...key(channelId),
  clientMessageId: `id-${channelId}-${index}`,
  text: "Hi",
  status: "waiting",
  problem: null,
  workspaceName: "Analytical Engine",
  channelName: channelId,
  reply: null,
  ...extra,
});

describe("classifySendFailure", () => {
  it.each([
    ["no server", new ServerUnreachable({ reason: "no-server" }), { kind: "keep-waiting" }],
    ["no connection", new ServerUnreachable({ reason: "network" }), { kind: "keep-waiting" }],
    ["a timeout", new ServerUnreachable({ reason: "timeout" }), { kind: "keep-waiting" }],
    [
      "a 502, 503, 504 or 429",
      new ServerUnreachable({ reason: "unavailable" }),
      { kind: "keep-waiting" },
    ],
    [
      "any other answer (a 500, a 413, a body it cannot read)",
      new ServerUnreachable({ reason: "unexpected-answer" }),
      { kind: "unexpected" },
    ],
    ["a 401", new NotSignedIn({ message: "" }), { kind: "sign-in" }],
    [
      "a 403",
      new WorkspaceActionNotAllowed({ message: "" }),
      { kind: "refused", problem: "not-in-channel", gone: undefined },
    ],
    [
      "a 404 for a reply whose parent the server does not find, which says nothing of the channel",
      new MessageNotFound({ message: "" }),
      { kind: "refused", problem: "thread-gone", gone: undefined },
    ],
    [
      "a 403 for a reply to a message that cannot have a thread",
      new ReplyNotAllowed({ message: "" }),
      { kind: "refused", problem: "cannot-reply", gone: undefined },
    ],
    [
      "a 403 for a one-to-one whose other person left",
      new ConversationPersonGone({ message: "" }),
      { kind: "refused", problem: "person-left", gone: undefined },
    ],
    [
      "a 400",
      new InvalidWorkspaceRequest({ message: "" }),
      { kind: "refused", problem: "invalid", gone: undefined },
    ],
    [
      "a channel gone",
      new ChannelNotFound({ message: "" }),
      { kind: "refused", problem: "gone", gone: "channel" },
    ],
    [
      "a workspace gone",
      new WorkspaceNotFound({ message: "" }),
      { kind: "refused", problem: "gone", gone: "workspace" },
    ],
    [
      "a file the server no longer holds for the person",
      new FileNotFound({ message: "" }),
      { kind: "refused", problem: "files-gone", gone: undefined },
    ],
    [
      "a file not ready to send",
      new FileNotReady({ message: "" }),
      { kind: "refused", problem: "files-gone", gone: undefined },
    ],
    [
      "a request the app could not build",
      new RequestNotEncoded(),
      { kind: "refused", problem: "not-done", gone: undefined },
    ],
    [
      "an answer the send route never gives",
      new MemberNotFound({ message: "" }),
      { kind: "refused", problem: "not-done", gone: undefined },
    ],
    [
      "another answer the send route never gives",
      new ChannelNameTaken({ message: "" }),
      { kind: "refused", problem: "not-done", gone: undefined },
    ],
  ])("classifies %s", (_name, failure: SendMessageFailure, expected) => {
    expect(classifySendFailure(failure)).toEqual(expected);
  });
});

describe("the pause before trying again", () => {
  it.each([
    [1, 2_000],
    [2, 4_000],
    [3, 8_000],
    [5, 32_000],
    [6, 60_000],
    [40, 60_000],
    // Never shorter than the first, whatever it is given.
    [0, 2_000],
  ])("after %d failed tries in a row is %d ms", (failures, pause) => {
    expect(sendRetryPause(failures)).toBe(pause);
  });
});

describe("the try while offline", () => {
  it("goes round the channels with a waiting message", () => {
    const waiting = [key("general"), key("design"), key("plans")];
    expect([0, 1, 2, 3, 4].map((turn) => probeChannel(waiting, turn)?.channelId)).toEqual([
      "general",
      "design",
      "plans",
      "general",
      "design",
    ]);
    expect(probeChannel([], 3)).toBeUndefined();
  });
});

describe("the caps of the queue", () => {
  it(`stops at ${maxUnsentPerChannel} in a channel and ${maxUnsentPerAccount} in an account`, () => {
    const channelFull = Array.from({ length: maxUnsentPerChannel }, (_, index) => unsent(index));
    expect(queueFull(channelFull, key("general"))).toEqual({
      scope: "channel",
      count: maxUnsentPerChannel,
    });
    expect(queueFull(channelFull, key("design"))).toBeNull();
    const accountFull = Array.from({ length: maxUnsentPerAccount }, (_, index) =>
      unsent(index, `channel-${index % 10}`),
    );
    expect(queueFull(accountFull, key("design"))).toEqual({
      scope: "account",
      count: maxUnsentPerAccount,
    });
  });

  it("does not count messages whose channel is gone for the person", () => {
    const gone = Array.from({ length: maxUnsentPerChannel }, (_, index) =>
      unsent(index, "general", { status: "not-sent", problem: "gone" }),
    );
    expect(queueFull(gone, key("general"))).toBeNull();
    // Refused for another reason, they still count: the person can act on them.
    const refused = gone.map((entry) => ({ ...entry, problem: "invalid" as const }));
    expect(queueFull(refused, key("general"))?.scope).toBe("channel");
  });
});

describe("the notice when a channel or workspace is gone", () => {
  it.each([
    [1, "channel", "plans", "1 message you wrote in #plans was not sent."],
    [2, "channel", "plans", "2 messages you wrote in #plans were not sent."],
    [
      3,
      "workspace",
      "Analytical Engine",
      "3 messages you wrote in Analytical Engine were not sent.",
    ],
    [1, "channel", "", "1 message you wrote in a channel you are no longer in was not sent."],
    [
      2,
      "channel",
      "@Grace, Linus",
      "2 messages you wrote in the conversation with Grace, Linus were not sent.",
    ],
  ] as const)("for %d in a %s named %j", (count, gone, name, expected) => {
    expect(goneNotice(count, gone, name)).toBe(expected);
  });
});

const notSent = (problem: UnsentMessage["problem"]): Partial<UnsentMessage> => ({
  status: "not-sent",
  problem,
});

describe("what to send next", () => {
  it.each([
    ["the channel's first waiting message", [unsent(1), unsent(2)], [], "id-general-1"],
    [
      "past one not sent, which does not hold the channel up",
      [unsent(1, "general", notSent("invalid")), unsent(2)],
      [],
      "id-general-2",
    ],
    [
      "nothing while one of the channel's is being sent",
      [unsent(1), unsent(2)],
      ["id-general-1"],
      undefined,
    ],
    ["only the channel's own", [unsent(1, "design"), unsent(2)], [], "id-general-2"],
    ["nothing when none waits", [unsent(1, "general", notSent("gone"))], [], undefined],
  ])("sends %s", (_case, queue, sending, expected) => {
    expect(nextToSend(queue, key("general"), new Set(sending))?.clientMessageId).toBe(expected);
  });

  it("lists the channels with a waiting message once each, in the order of their first", () => {
    const queue = [
      unsent(1, "design"),
      unsent(2, "general", notSent("invalid")),
      unsent(3, "general"),
      unsent(4, "design"),
      unsent(5, "plans", notSent("gone")),
    ];
    expect(channelsWaiting(queue).map((channel) => channel.channelId)).toEqual([
      "design",
      "general",
    ]);
  });
});

describe("the counts and rows the window gets", () => {
  const queue = [
    unsent(1),
    unsent(2, "general", notSent("invalid")),
    unsent(3, "plans", notSent("gone")),
    unsent(4, "plans", notSent("was-gone")),
    { ...unsent(5), accountId: "grace" },
  ];

  it("counts each channel's waiting, not sent and gone messages, per account", () => {
    expect(
      unsentCountsOf(queue).map((count) => [
        count.accountId,
        count.channelId,
        count.waiting,
        count.notSent,
        count.gone,
      ]),
    ).toEqual([
      ["ada", "general", 1, 1, 0],
      ["ada", "plans", 0, 2, 1],
      ["grace", "general", 1, 0, 0],
    ]);
  });

  it("shows a channel's messages there, but never a gone one", () => {
    expect(
      unsentRowsFor(queue, key("general"), new Set(["id-general-1"]), new Set(), "Ada").map(
        (row) => [row.clientMessageId, row.status, row.problem],
      ),
    ).toEqual([
      ["id-general-1", "sending", null],
      ["id-general-2", "not-sent", problemSentences.invalid],
    ]);
    expect(
      unsentRowsFor(queue, key("plans"), new Set(), new Set(), "Ada").map((row) => [
        row.clientMessageId,
        row.problem,
      ]),
    ).toEqual([["id-plans-4", problemSentences["was-gone"]]]);
  });

  it("offers Delete for a message not sent, and for one waiting once a try failed and none is out", () => {
    const waiting = unsent(1);
    const id = waiting.clientMessageId;
    expect(canDeleteUnsent(unsent(2, "general", notSent("invalid")), new Set(), new Set())).toBe(
      true,
    );
    // Waiting, never tried and failed: it may be on its way soon.
    expect(canDeleteUnsent(waiting, new Set(), new Set())).toBe(false);
    expect(canDeleteUnsent(waiting, new Set(), new Set([id]))).toBe(true);
    // Being sent now: the server may save it all the same.
    expect(canDeleteUnsent(waiting, new Set([id]), new Set([id]))).toBe(false);
    expect(
      unsentRowsFor([waiting], key("general"), new Set(), new Set([id]), "Ada").map((row) => [
        row.status,
        row.canDelete,
      ]),
    ).toEqual([["waiting", true]]);
  });

  it("lists only gone messages in Messages not sent, of the accounts shown", () => {
    const rows = goneRowsOf(queue, new Set(["ada"]), undefined);
    expect(rows.map((row) => [row.clientMessageId, row.problem, row.canTryAgain])).toEqual([
      ["id-plans-3", null, false],
    ]);
    expect(goneRowsOf(queue, new Set(["grace"]), undefined)).toEqual([]);
  });

  it("lists the refused messages of a conversation out of the list on screen, with Try again", () => {
    const ofConversation = { channelName: "@Grace" };
    const hidden = [
      unsent(6, "hidden", { ...ofConversation, ...notSent("person-left") }),
      // Waiting: it sends by itself, which brings its conversation back.
      unsent(7, "hidden", ofConversation),
      unsent(8, "hidden", { ...ofConversation, ...notSent("gone") }),
      // Not sent in a channel of the list: its channel shows it.
      unsent(9, "general", notSent("invalid")),
      // Refused in a public channel out of the list: it shows there, with Join.
      unsent(10, "news", notSent("not-in-channel")),
      // Refused in a conversation of the list: its conversation shows it.
      unsent(11, "listed", { channelName: "@Alan", ...notSent("person-left") }),
    ];
    const list = {
      accountId: "ada",
      workspaceId: "engine",
      channelIds: ["general", "listed"],
    };
    expect(
      goneRowsOf(hidden, new Set(["ada"]), list).map((row) => [
        row.clientMessageId,
        row.problem,
        row.canTryAgain,
      ]),
    ).toEqual([
      ["id-hidden-6", problemSentences["person-left"], true],
      ["id-hidden-8", null, false],
    ]);
    // Only for the workspace on screen, with its list known, and the accounts shown.
    expect(
      goneRowsOf(hidden, new Set(["ada"]), { ...list, workspaceId: "other" }).map(
        (row) => row.clientMessageId,
      ),
    ).toEqual(["id-hidden-8"]);
    expect(
      goneRowsOf(hidden, new Set(["ada"]), undefined).map((row) => row.clientMessageId),
    ).toEqual(["id-hidden-8"]);
    expect(goneRowsOf(hidden, new Set(["grace"]), list)).toEqual([]);
  });

  it("counts what a 404 makes gone: every message there that is not gone yet", () => {
    expect(notGoneCountIn(queue, "engine", "plans")).toBe(1);
    expect(notGoneCountIn(queue, "engine")).toBe(4);
    expect(notGoneCountIn(queue, "elsewhere")).toBe(0);
  });
});

describe("tokens the server refused", () => {
  it("goes on by itself once with each token confirmed, two refused at once included", () => {
    const refused = new Set(["token-a", "token-b"]);
    // Both checked by Accounts: they leave the signed-in sessions.
    const checking = followRefusals(noTokenDoubts, refused, new Set());
    expect([...checking.doubts.beingChecked]).toEqual(["token-a", "token-b"]);
    expect(checking.confirmed).toEqual([]);
    // Both back: confirmed, each once.
    const back = followRefusals(checking.doubts, refused, new Set(["token-a", "token-b"]));
    expect(back.confirmed).toEqual(["token-a", "token-b"]);
    expect([...back.doubts.resumed]).toEqual(["token-a", "token-b"]);
    // Refused and confirmed again: not again by itself.
    const again = followRefusals(
      followRefusals(back.doubts, refused, new Set()).doubts,
      refused,
      new Set(["token-a", "token-b"]),
    );
    expect(again.confirmed).toEqual([]);
  });

  it("does not count a token that never left the signed-in sessions as confirmed", () => {
    const followed = followRefusals(noTokenDoubts, new Set(["token-a"]), new Set(["token-a"]));
    expect(followed.confirmed).toEqual([]);
    expect(followed.doubts.beingChecked.size).toBe(0);
  });

  it("doubts a token refused again after it went on by itself, and only that one", () => {
    const resumed = { ...noTokenDoubts, resumed: new Set(["token-a"]) };
    const first = refusedOnSend(resumed, "token-a");
    expect(first.doubted).toBe(true);
    expect([...first.doubts.doubted]).toEqual(["token-a"]);
    const other = refusedOnSend(first.doubts, "token-b");
    expect(other.doubted).toBe(false);
    expect([...other.doubts.doubted]).toEqual(["token-a"]);
  });
  it("forgets everything about a token once a send with it succeeds, and only that one", () => {
    const doubts = {
      beingChecked: new Set(["token-b"]),
      resumed: new Set(["token-a", "token-b"]),
      doubted: new Set(["token-a"]),
    };
    const worked = tokenWorked(doubts, "token-a");
    expect([...worked.resumed]).toEqual(["token-b"]);
    expect([...worked.doubted]).toEqual([]);
    expect([...worked.beingChecked]).toEqual(["token-b"]);
    // Refused again later, it is handled as the first time.
    expect(refusedOnSend(worked, "token-a").doubted).toBe(false);
    // Nothing known of it: the same object.
    expect(tokenWorked(worked, "token-c")).toBe(worked);
  });
});

describe("answers the app does not expect", () => {
  it("count against a message only while other calls of its session succeed", () => {
    const none = { byPerson: false, recentSuccess: false };
    // Nothing succeeded lately, and it is the first: the server may be failing.
    expect(unexpectedAnswerCounts({ ...none, previous: undefined, successesNow: 4 })).toBe(false);
    // Nothing succeeded since the last one: the server is failing.
    expect(
      unexpectedAnswerCounts({ ...none, previous: { successesThen: 4 }, successesNow: 4 }),
    ).toBe(false);
    // Something did: this message may be the problem.
    expect(
      unexpectedAnswerCounts({ ...none, previous: { successesThen: 4 }, successesNow: 5 }),
    ).toBe(true);
    // Something succeeded lately.
    expect(
      unexpectedAnswerCounts({
        ...none,
        recentSuccess: true,
        previous: undefined,
        successesNow: 4,
      }),
    ).toBe(true);
    // The person asked with Try again.
    expect(
      unexpectedAnswerCounts({ ...none, byPerson: true, previous: undefined, successesNow: 0 }),
    ).toBe(true);
  });

  it("take a success as recent within the window", () => {
    expect(succeededRecently(undefined, 10)).toBe(false);
    expect(succeededRecently(1_000, 1_000 + recentSuccessWindow)).toBe(true);
    expect(succeededRecently(1_000, 1_001 + recentSuccessWindow)).toBe(false);
  });
});

const status = (offline: boolean, unconfirmed: boolean, queueUnread: boolean) =>
  sendQueueStatusOf({ offline, unconfirmed, queueUnread });

describe("the channel's send status", () => {
  it("says the queue is being read only when nothing else stops sending", () => {
    expect(status(false, false, false)).toBe("idle");
    expect(status(false, false, true)).toBe("reading");
    expect(status(true, false, true)).toBe("offline");
    expect(status(true, true, true)).toBe("unconfirmed");
  });
});

/** What makes an unsent message a reply in the thread of `parentMessageId`. */
const thread = (parentMessageId: string, alsoInChannel = false) => ({
  reply: { parentMessageId, parentExcerpt: "The question", parentExcerptCut: false, alsoInChannel },
});

describe("unsent replies", () => {
  it("show in the main list only when also sent there, and count per thread", () => {
    const queue = [
      unsent(1),
      unsent(2, "general", thread("p-1")),
      unsent(3, "general", { ...thread("p-1", true), status: "not-sent", problem: "thread-gone" }),
      unsent(4, "general", thread("p-2")),
    ];
    const rows = unsentRowsFor(
      queue,
      key("general"),
      new Set([unsent(4).clientMessageId]),
      new Set(),
      "Ada",
    );
    expect(rows.filter(showsInMainList).map((row) => row.clientMessageId)).toEqual([
      "id-general-1",
      "id-general-3",
    ]);
    expect(rows[1]?.reply).toEqual({
      parentMessageId: "p-1",
      parentExcerpt: "The question",
      parentExcerptCut: false,
      alsoInChannel: false,
    });
    expect(rows[2]?.problem).toBe(problemSentences["thread-gone"]);
    expect(unsentRepliesCountsOf(rows)).toEqual([
      { parentMessageId: "p-1", waiting: 1, notSent: 1 },
      { parentMessageId: "p-2", waiting: 1, notSent: 0 },
    ]);
  });

  it("show in Messages not sent when their thread cannot be replied to, by the reason alone", () => {
    const refused = [
      unsent(1, "general", { ...thread("p-1"), ...notSent("thread-gone") }),
      unsent(2, "general", { ...thread("p-2", true), ...notSent("cannot-reply") }),
      // Refused for another reason: its thread's panel and line show it.
      unsent(3, "general", { ...thread("p-3"), ...notSent("not-done") }),
      // Waiting: not refused at all.
      unsent(4, "general", thread("p-1")),
    ];
    expect(
      goneRowsOf(refused, new Set(["ada"]), undefined).map((row) => [
        row.clientMessageId,
        row.problem,
        row.canTryAgain,
      ]),
    ).toEqual([
      ["id-general-1", problemSentences["thread-gone"], false],
      ["id-general-2", problemSentences["cannot-reply"], false],
    ]);
    // The rule the dialog's actions ask is the same.
    expect(refused.map((entry) => notSentListingOf(entry, undefined))).toEqual([
      { saysWhy: true, canTryAgain: false },
      { saysWhy: true, canTryAgain: false },
      undefined,
      undefined,
    ]);
  });

  it("go in the order written with the channel's messages, and count toward its cap", () => {
    const queue = [unsent(1, "general", thread("p-1")), unsent(2)];
    expect(nextToSend(queue, key("general"), new Set())?.clientMessageId).toBe("id-general-1");
    const full = Array.from({ length: maxUnsentPerChannel }, (_, index) =>
      unsent(index, "general", index % 2 === 0 ? thread("p-1") : {}),
    );
    expect(queueFull(full, key("general"))).toEqual({
      scope: "channel",
      count: maxUnsentPerChannel,
    });
  });
});

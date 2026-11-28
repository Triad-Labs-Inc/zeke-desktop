import {
  ChannelNameTaken,
  ChannelNotFound,
  InvalidWorkspaceRequest,
  MemberNotFound,
  NotSignedIn,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { maxUnsentPerAccount, maxUnsentPerChannel } from "@zeke/shared/unsentMessages";
import { describe, expect, it } from "vitest";
import type { UnsentMessage } from "../src/main/cache/unsentMessages.ts";
import {
  classifySendFailure,
  goneNotice,
  probeChannel,
  queueFull,
  sendRetryPause,
} from "../src/main/messages/sendQueue.ts";
import { RequestNotEncoded, ServerUnreachable } from "../src/main/ServerApi.ts";

/** The rules of the send queue as pure functions (`sendQueue.ts`), case by case. */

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
  ])("classifies %s", (_name, failure, expected) => {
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
  ] as const)("for %d in a %s named %j", (count, gone, name, expected) => {
    expect(goneNotice(count, gone, name)).toBe(expected);
  });
});

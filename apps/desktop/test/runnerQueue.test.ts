import type { RunnerToMainEnvelope, RunnerToMainMessage } from "@zeke/shared";
import { localServerLimits } from "@zeke/shared/localServerRules";
import { expect, it } from "vitest";
import {
  makeRunnerOutboundQueue,
  maxUnackedBytesPerLocalServer,
  maxUnackedLocalServerBytes,
} from "../src/runner/runnerQueue.ts";

/** Main takes nothing until `handleAck`. */
const makeStalled = () => {
  const sent: Array<RunnerToMainEnvelope> = [];
  const queue = makeRunnerOutboundQueue({
    sendEnvelope: (envelope) => sent.push(envelope),
    getEpoch: () => 1,
  });
  return { sent, queue };
};

const received = (serverId: string, message: string): RunnerToMainMessage => ({
  _tag: "local_server_received",
  serverId,
  message,
});

it("keeps what local servers say within budgets while main takes nothing", () => {
  const { sent, queue } = makeStalled();
  const message = "x".repeat(localServerLimits.maxMessageBytes);
  const sayAll = (serverId: string) => {
    let count = 0;
    while (queue.emit(received(serverId, message))) {
      count += 1;
      expect(count * message.length).toBeLessThanOrEqual(maxUnackedBytesPerLocalServer);
    }
    return count;
  };
  const taken = sayAll("one");
  expect(taken).toBeGreaterThan(1);
  // One that floods takes no room from a quiet one.
  expect(queue.emit(received("quiet", "{}"))).toBe(true);
  for (const serverId of ["two", "three", "four"]) sayAll(serverId);
  // All but the quiet one said the same.
  expect((sent.length - 1) * message.length).toBeLessThanOrEqual(maxUnackedLocalServerBytes);
  expect(queue.emit(received("five", message))).toBe(false);

  // All else goes on: its end, and what runs say.
  const before = sent.length;
  const end = { _tag: "local_server_ended", serverId: "one", reason: "misbehaved" } as const;
  expect(queue.emit({ ...end, detail: null })).toBe(true);
  const createdAt = "2027-01-01T00:00:00.000Z";
  expect(queue.emit({ _tag: "TextDelta", runId: "run", delta: "a", createdAt })).toBe(true);
  expect(sent).toHaveLength(before + 2);

  queue.handleAck(1);
  expect(queue.emit(received("one", message))).toBe(true);
  expect(queue.emit(received("one", message))).toBe(false);
  queue.handleAck(sent.length);
  expect(sayAll("one")).toBe(taken);
});

it("takes the longest message a server may send, whatever is in it", () => {
  const { queue } = makeStalled();
  expect(queue.emit(received("one", '"'.repeat(localServerLimits.maxMessageBytes)))).toBe(true);
});

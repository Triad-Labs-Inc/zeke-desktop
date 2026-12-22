import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, assert, describe, it } from "vitest";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import {
  findAntigravityTurnFailure,
  readLastAntigravityStep,
} from "../src/runner/adapters/antigravityTurnOutcome.ts";
import {
  createDeferred,
  makeAntigravityRunInput,
  makeReadyAntigravityDeps,
  makeStandardMockAcpServer,
} from "./studioAntigravityTestHelpers.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";

afterEach(() => {
  cleanupTempDirs();
});

const answer = 15;
const error = 17;

/** Writes a session record shaped like the ones `agy` 1.6.2 keeps. */
const writeRecord = (steps: ReadonlyArray<readonly [type: number, payload: string]>): string => {
  const recordsDir = makeTempDir("zeke-agy-records-");
  const database = new DatabaseSync(path.join(recordsDir, "s1.db"));
  database.exec(
    "CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, step_payload blob)",
  );
  steps.forEach(([type, payload], idx) => {
    database
      .prepare("INSERT INTO steps VALUES (?, ?, ?)")
      .run(idx, type, new TextEncoder().encode(payload));
  });
  database.close();
  return recordsDir;
};

const failureOf = (
  recordsDir: string,
  over: Partial<Parameters<typeof findAntigravityTurnFailure>[0]> = {},
) =>
  findAntigravityTurnFailure({
    stopReason: "end_turn",
    hasUnansweredRequest: false,
    sessionId: "s1",
    lastStepBefore: -1,
    recordsDir,
    ...over,
  });

describe("Antigravity turn outcome", () => {
  it("fails a turn whose session record ends in an error, with the reason", () => {
    const failed = writeRecord([
      [answer, "Working on it"],
      [error, "Error 503, Message: The model is overloaded., Status: UNAVAILABLE\ngoroutine 1"],
    ]);
    assert.deepStrictEqual(failureOf(failed), {
      errorCode: "antigravity_turn_failed",
      errorMessage: "Antigravity stopped because of an error: The model is overloaded.",
    });

    const quota = writeRecord([[error, "RESOURCE_EXHAUSTED (code 429): Out of quota"]]);
    assert.strictEqual(failureOf(quota)?.errorCode, "antigravity_usage_limit");

    const expired = writeRecord([[error, "UNAUTHENTICATED (code 401): Invalid credentials"]]);
    assert.strictEqual(failureOf(expired)?.errorCode, "provider_signed_out");
  });

  it("keeps good turns completed, including after an error the agent recovered from", () => {
    const recovered = writeRecord([
      [error, "UNAVAILABLE (code 503): Try later"],
      [answer, "Done"],
    ]);
    assert.isNull(failureOf(recovered));

    // An earlier turn's error is not this turn's.
    const earlier = writeRecord([[error, "UNAVAILABLE (code 503): Try later"]]);
    assert.strictEqual(readLastAntigravityStep("s1", earlier), 0);
    assert.isNull(failureOf(earlier, { lastStepBefore: 0 }));
  });

  it("takes the turn at its word when the record is missing or unreadable", () => {
    const empty = makeTempDir("zeke-agy-records-");
    assert.strictEqual(readLastAntigravityStep("s1", empty), -1);
    assert.isNull(failureOf(empty));
    assert.isNull(failureOf(empty, { sessionId: "../s1" }));
    assert.strictEqual(
      failureOf(empty, { stopReason: "refusal" })?.errorCode,
      "antigravity_usage_limit",
    );
    assert.strictEqual(
      failureOf(empty, { stopReason: "max_tokens" })?.errorCode,
      "antigravity_turn_limit",
    );
  });

  it("reports a run as failed when its own turn, not an earlier one, ended in an error", async () => {
    const recordsDir = writeRecord([[error, "UNAVAILABLE (code 503): Old failure"]]);
    const record = path.join(recordsDir, "s1.db");
    const run = async (newStep: readonly [type: number, payload: string]) => {
      const terminals: Array<{ readonly status: string; readonly errorMessage?: string | null }> =
        [];
      const adapter = makeAntigravityAdapter({
        discoveryDeps: makeReadyAntigravityDeps(),
        sessionRecordsDir: recordsDir,
        spawnAcp: async () =>
          makeStandardMockAcpServer({
            sessionId: "s1",
            onPrompt: (msg, send) => {
              const database = new DatabaseSync(record);
              database
                .prepare("INSERT INTO steps SELECT max(idx) + 1, ?, ? FROM steps")
                .run(newStep[0], new TextEncoder().encode(newStep[1]));
              database.close();
              send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
            },
          }),
      });
      const handle = await adapter.startRun(
        makeAntigravityRunInput({
          workDir: makeTempDir("zeke-agy-turn-"),
          onTerminal: (info) => terminals.push(info),
        }),
      );
      await handle.done;
      return terminals[0];
    };
    assert.strictEqual((await run([answer, "Done"]))?.status, "completed");
    const failed = await run([error, "UNAVAILABLE (code 503): New failure"]);
    assert.strictEqual(failed?.status, "failed");
    assert.include(failed?.errorMessage ?? "", "New failure");
  });

  it("fails a run that ends while an approval is still waiting", async () => {
    const asked = createDeferred();
    const terminals: Array<{ readonly status: string; readonly errorCode?: string | null }> = [];
    const adapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      sessionRecordsDir: makeTempDir("zeke-agy-records-"),
      spawnAcp: async () =>
        makeStandardMockAcpServer({
          sessionId: "acp-waiting-1",
          onPrompt: (msg, send) => {
            send({
              jsonrpc: "2.0",
              id: 900,
              method: "session/request_permission",
              params: {
                sessionId: "acp-waiting-1",
                toolCall: { kind: "execute", title: "ls", rawInput: { command: "ls" } },
                options: [{ optionId: "allow", kind: "allow_once" }],
              },
            });
            // What `agy` did when it was stopped mid-approval.
            void asked.promise.then(() =>
              send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }),
            );
          },
        }),
    });
    const handle = await adapter.startRun(
      makeAntigravityRunInput({
        workDir: makeTempDir("zeke-agy-waiting-"),
        onApproval: () => {
          asked.resolve();
          return new Promise(() => {});
        },
        onTerminal: (info) => terminals.push(info),
      }),
    );
    await handle.done;
    assert.lengthOf(terminals, 1);
    assert.strictEqual(terminals[0]?.status, "failed");
    assert.strictEqual(terminals[0]?.errorCode, "antigravity_turn_failed");
  });
});

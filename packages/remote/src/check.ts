import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Job } from "./lanes.ts";
import type { Pool, Result } from "./pool.ts";

const shownLines = 150;

const tail = (text: string) => {
  const lines = text.trimEnd().split("\n");
  return lines.length <= shownLines
    ? lines.join("\n")
    : [`(the last ${shownLines} of ${lines.length} lines)`, ...lines.slice(-shownLines)].join("\n");
};

/**
 * Runs every lane, as many at once as there are machines, and says how each
 * went as soon as it ends. All of them run even when one fails, so one check
 * shows everything there is to fix.
 */
export const runCheck = async (options: {
  readonly pool: Pick<Pool, "run">;
  readonly lanes: ReadonlyArray<Job>;
  readonly runHere: (job: Job) => Promise<number>;
  readonly stopped: () => boolean;
  readonly say: (line: string) => void;
}): Promise<number> => {
  let logs: string | null = null;
  let failed = 0;

  const runLane = async (job: Job, claimed: () => void) => {
    let text = "";
    const attempt = (): Promise<Result> => {
      text = "";
      return options.pool.run(
        job,
        (_, chunk) => {
          text += chunk;
        },
        claimed,
      );
    };
    let result = await attempt();
    if (result.kind === "done" && result.code !== 0 && result.outOfMemory) {
      options.say(`${job.name}: ran out of memory, once more`);
      result = await attempt();
    }
    if (options.stopped()) {
      return;
    }
    if (result.kind === "nowhere") {
      options.say(`${job.name}: ${result.why}; running it here`);
      const from = performance.now();
      const code = await options.runHere(job);
      const seconds = (performance.now() - from) / 1000;
      failed += code === 0 ? 0 : 1;
      options.say(
        `${job.name}: ${code === 0 ? "passed" : "FAILED"} here, ${Math.round(seconds)} s`,
      );
      return;
    }
    const { code, seconds } = result;
    if (code === 0) {
      options.say(`${job.name}: passed, ${Math.round(seconds)} s`);
      return;
    }
    failed += 1;
    logs ??= mkdtempSync(path.join(tmpdir(), "zeke-remote-check-"));
    const log = path.join(logs, `${job.name.replaceAll(" ", "-")}.log`);
    writeFileSync(log, text);
    options.say(
      [
        `${job.name}: FAILED, ${code === 124 ? "stopped for taking too long" : `exit ${code}`}, ${Math.round(seconds)} s`,
        tail(text),
        `^ ${job.name}: ${job.command.join(" ")}`,
        `  full output: ${log}`,
      ].join("\n"),
    );
  };

  // Kept until every lane has ended: the others still hold machines.
  const errors: Array<unknown> = [];
  const running: Array<Promise<void>> = [];
  for (const job of options.lanes) {
    if (options.stopped() || errors.length > 0) {
      break;
    }
    // One claim at a time keeps the lanes' order.
    const claimed = Promise.withResolvers<void>();
    const lane = runLane(job, claimed.resolve).catch((error: unknown) => {
      errors.push(error);
    });
    running.push(lane);
    await Promise.race([claimed.promise, lane]);
  }
  await Promise.all(running);
  if (errors.length > 0) {
    throw new Error("a part of the check could not be run", { cause: errors[0] });
  }
  return options.stopped() ? 130 : failed;
};

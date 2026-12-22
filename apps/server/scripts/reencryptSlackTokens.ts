import { makeDatabase } from "@zeke/db";
import { Effect, Option, Redacted } from "effect";
import {
  makeDatabaseSlackTokenReencryptionStore,
  reencryptSlackTokens,
} from "../src/slack/slackTokenReencryption.ts";
import {
  readTokenKeyringBytes,
  tokenKeyConfigName,
  tokenKeysConfigName,
  tokenKeyVersionConfigName,
} from "../src/slack/slackTokens.ts";

const parseArgs = (argv: ReadonlyArray<string>): { dryRun: boolean; batchSize: number } => {
  let dryRun = false;
  let batchSize = 100;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--batch-size") {
      const next = argv[index + 1];
      if (next === undefined || !/^\d+$/.test(next) || Number(next) < 1) {
        throw new Error("--batch-size must be a positive integer.");
      }
      batchSize = Number(next);
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { dryRun, batchSize };
};

const envOption = (name: string): Option.Option<string> => {
  const value = process.env[name];
  return value === undefined ? Option.none() : Option.some(value);
};

const main = async () => {
  const options = parseArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required.");
  }

  const summary = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const keyring = yield* readTokenKeyringBytes({
          legacyKey: envOption(tokenKeyConfigName),
          keys: envOption(tokenKeysConfigName),
          activeVersion: envOption(tokenKeyVersionConfigName),
        });
        const database = yield* makeDatabase(Effect.succeed(Redacted.make(databaseUrl)));
        const store = makeDatabaseSlackTokenReencryptionStore(database);
        return yield* reencryptSlackTokens(store, keyring, options);
      }),
    ),
  );
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
};

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`reencrypt-slack-tokens failed: ${message}\n`);
  process.exitCode = 1;
});

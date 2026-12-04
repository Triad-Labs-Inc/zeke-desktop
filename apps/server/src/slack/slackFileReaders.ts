import {
  type Database,
  type DatabaseError,
  findSlackAuthorReader,
  findSlackBotReader,
  type LinkedChannel,
  listSlackChannelReaders,
  type SlackReadToken,
} from "@zeke/db";
import { Effect, Option, type Redacted } from "effect";
import type { TimeoutError } from "effect/Cause";
import { SlackTokenRevoked } from "./slackApi.ts";
import type { ReadAsBot } from "./slackBotReads.ts";

/**
 * Whose Slack token reads a Slack file left in Slack for a download
 * (`slackFileDownloads.ts`), in order. Each source answers its readers for
 * the file's message; the download tries them in the sources' order,
 * once each by {@link SlackFileReader.key}, at most
 * {@link slackFileReadersAtMost}, and stops at the first that reads the
 * file.
 *
 * 1. `bot`, with `SLACK_BOT=on` only: the Zeke Sync bot, when it is in the
 *    linked Slack channel (`findSlackBotReader`), so no person's token is
 *    spent. It reads only a file Slack says is shared in that channel, as
 *    every reader does (`judgeSlackFile`), and only for someone who may
 *    read the Zeke channel, so it widens nothing. With the switch off this
 *    source is not there, and the order is the two below.
 * 2. `author`: the message's Slack author's own connected account. They
 *    shared the file, so Slack lets them read it whatever channel they are
 *    in now.
 * 3. `channel`: the connected accounts that may read the linked Slack
 *    channel (`listSlackChannelReaders`): those in it first, then, for a
 *    public channel, the others.
 *
 * Every person's token goes through `Slack.ts`'s `withReadToken`, so one
 * that no longer decrypts, or that Slack answers is dead, marks its
 * account before the next reader is tried; the bot's goes through
 * `readAsBot` (`slackBotReads.ts`), which marks the bot the same way.
 * Every other answer to the bot is judged as a person's is.
 */

/** The most readers one download tries before it says nobody can reach the file. */
export const slackFileReadersAtMost = 4;

/** What a download asks the sources about. */
export interface SlackFileTarget {
  readonly linked: LinkedChannel;
  /** The Slack user id of the message's author, when Zeke knows one. */
  readonly authorSlackUserId: string | null;
}

/** One token a download may read the file with. */
export interface SlackFileReader {
  /**
   * The source it came from, for tests and fixed log words: `bot`,
   * `author`, `channel` or another.
   */
  readonly source: string;
  /** Who it is, the same for every source (a person's account is `account:<user id>`): tried once. */
  readonly key: string;
  /** Runs `call` with the token. */
  readonly use: <A, E>(
    call: (token: Redacted.Redacted) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SlackTokenRevoked>;
}

/** Where readers come from (see the top of this file). */
export interface SlackFileReaderSource {
  readonly source: string;
  readonly readers: (
    target: SlackFileTarget,
  ) => Effect.Effect<ReadonlyArray<SlackFileReader>, DatabaseError | TimeoutError>;
}

/** A connected account's token for a read that acts for nobody, as `Slack.ts` gives it. */
export type WithReadToken = <A, E>(
  workspaceId: string,
  entry: SlackReadToken,
  call: (token: Redacted.Redacted) => Effect.Effect<A, E>,
) => Effect.Effect<A, E | SlackTokenRevoked>;

export interface SlackFileReaderDeps {
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  readonly withReadToken: WithReadToken;
  /**
   * A read as the bot (`slackBotReads.ts`); `null` with `SLACK_BOT=off`,
   * which leaves its source out, so no query is made for it.
   */
  readonly readAsBot: ReadAsBot | null;
}

/** A person's connected account as a reader of `source`. */
const accountReader = (
  deps: SlackFileReaderDeps,
  source: string,
  linked: LinkedChannel,
  entry: SlackReadToken,
): SlackFileReader => ({
  source,
  key: `account:${entry.userId}`,
  use: (call) => deps.withReadToken(linked.workspaceId, entry, call),
});

/**
 * The bot as the reader of the linked channel's files: one reader, keyed
 * `bot`, when {@link findSlackBotReader} finds it, which its reads then
 * reuse. `None` from {@link ReadAsBot} (the bot not in the channel after
 * all, or a dead token) fails as a dead token does, so the download goes
 * on to the next reader; Slack's other answers are the download's to
 * judge, as a person's are (a file Slack deleted ends it).
 */
const botSource = (deps: SlackFileReaderDeps, readAsBot: ReadAsBot): SlackFileReaderSource => ({
  source: "bot",
  readers: (target) =>
    target.linked.isDm
      ? Effect.succeed([])
      : deps
          .run(
            findSlackBotReader({
              workspaceId: target.linked.workspaceId,
              slackChannelId: target.linked.slackChannelId,
            }),
          )
          .pipe(
            Effect.map((found): ReadonlyArray<SlackFileReader> =>
              found === undefined
                ? []
                : [
                    {
                      source: "bot",
                      key: "bot",
                      use: (call) =>
                        // One method for both of its reads: both need `files:read`.
                        readAsBot(target.linked, "files.info", call, found).pipe(
                          Effect.flatMap(
                            Option.match({
                              onNone: () => Effect.fail(new SlackTokenRevoked()),
                              onSome: Effect.succeed,
                            }),
                          ),
                        ),
                    },
                  ],
            ),
          ),
});

/**
 * The sources Zeke has: the bot (with `SLACK_BOT=on`), the author's
 * account, then the channel's readers.
 */
export const slackFileReaderSources = (
  deps: SlackFileReaderDeps,
): ReadonlyArray<SlackFileReaderSource> => [
  ...(deps.readAsBot === null ? [] : [botSource(deps, deps.readAsBot)]),
  {
    source: "author",
    readers: (target) =>
      target.authorSlackUserId === null
        ? Effect.succeed([])
        : deps
            .run(findSlackAuthorReader(target.linked, target.authorSlackUserId))
            .pipe(
              Effect.map((entry) =>
                entry === undefined ? [] : [accountReader(deps, "author", target.linked, entry)],
              ),
            ),
  },
  {
    source: "channel",
    readers: (target) =>
      deps
        .run(listSlackChannelReaders(target.linked))
        .pipe(
          Effect.map((entries) =>
            entries.map((entry) => accountReader(deps, "channel", target.linked, entry)),
          ),
        ),
  },
];

/**
 * The readers to try for `target`, in the sources' order: each key once,
 * at most {@link slackFileReadersAtMost}. A source is asked only while
 * fewer are gathered.
 */
export const slackFileReadersFor = (
  sources: ReadonlyArray<SlackFileReaderSource>,
  target: SlackFileTarget,
) =>
  Effect.gen(function* () {
    const chosen: Array<SlackFileReader> = [];
    const seen = new Set<string>();
    for (const source of sources) {
      if (chosen.length >= slackFileReadersAtMost) {
        break;
      }
      for (const reader of yield* source.readers(target)) {
        if (chosen.length >= slackFileReadersAtMost) {
          break;
        }
        if (!seen.has(reader.key)) {
          seen.add(reader.key);
          chosen.push(reader);
        }
      }
    }
    return chosen;
  });

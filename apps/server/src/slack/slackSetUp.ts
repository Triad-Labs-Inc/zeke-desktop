import { Config, Effect, Option, Redacted } from "effect";
import type { SlackSetUp } from "./slackTypes.ts";
import { readTokenKeyBytes, tokenKeyConfigName } from "./slackTokens.ts";

/**
 * The Slack app's secrets, from Infisical (see `alchemy.run.ts`), read
 * like the sign-in secrets in `Server.ts`: reading a Config binds it to
 * the Worker as a secret, so only a Worker with a database gets them.
 * `docs/operations/slack-app.md` says where each comes from.
 *
 * Unlike the sign-in secrets they are optional, all four together: without
 * them the server runs as before and its Slack page says Slack is not set
 * up, so a developer with no Slack app of their own is not stopped. Some
 * but not all of them, or a token key that is not 32 bytes, stops the
 * start with a sentence that names the problem and never a value.
 *
 * A fifth setting, `SLACK_READ_MARKS`, is no secret and optional on its
 * own: `off` stops asking for the scopes of read marks
 * (`slackReadMarkScopes` in `slackOAuth.ts`); unset or `on` asks for them.
 *
 * A sixth, `SLACK_BOT`, is no secret either, and `off` unless set to `on`:
 * `on` asks for the bot's scopes when the workspace connects (and for
 * `groups:write.invites` from everyone) and lets an owner or admin approve
 * Zeke Sync. It stays `off` until the Slack app's settings have the bot
 * (`docs/operations/slack-app.md`, the owner's steps), so a server can be
 * deployed before them; with `off` Slack works exactly as before the bot.
 */

export const slackSecretNames = [
  "SLACK_CLIENT_ID",
  "SLACK_CLIENT_SECRET",
  "SLACK_SIGNING_SECRET",
  tokenKeyConfigName,
] as const;

/** Some secrets are set and some are not, or the key is not 32 bytes. */
const startRefused = (sentence: string) => Effect.die(new Error(sentence));

/** The setting that turns off asking for the scopes of read marks. */
export const readMarksConfigName = "SLACK_READ_MARKS";

/** Whether to ask for the scopes of read marks, from {@link readMarksConfigName}'s value. */
export const askReadMarksOf = (value: Option.Option<string>): Effect.Effect<boolean> => {
  if (Option.isNone(value)) {
    return Effect.succeed(true);
  }
  const word = value.value.trim().toLowerCase();
  if (word === "on" || word === "") {
    return Effect.succeed(true);
  }
  if (word === "off") {
    return Effect.succeed(false);
  }
  return startRefused(`${readMarksConfigName} must be on or off.`);
};

/** The setting that turns the Zeke Sync bot on. */
export const botConfigName = "SLACK_BOT";

/** Whether the bot is on, from {@link botConfigName}'s value: `off` unless `on`. */
export const botOnOf = (value: Option.Option<string>): Effect.Effect<boolean> => {
  if (Option.isNone(value)) {
    return Effect.succeed(false);
  }
  const word = value.value.trim().toLowerCase();
  if (word === "off" || word === "") {
    return Effect.succeed(false);
  }
  if (word === "on") {
    return Effect.succeed(true);
  }
  return startRefused(`${botConfigName} must be on or off.`);
};

/** `SlackSetUp` from the four secrets' values, or `undefined` when none is set. */
export const slackSetUpOf = (
  values: ReadonlyArray<Option.Option<Redacted.Redacted>>,
  askReadMarks = true,
  botOn = false,
): Effect.Effect<SlackSetUp | undefined> =>
  Effect.gen(function* () {
    const set = values.flatMap((value) => (Option.isSome(value) ? [value.value] : []));
    if (set.length === 0) {
      return undefined;
    }
    const [clientId, clientSecret, signingSecret, tokenKey] = values.map(Option.getOrUndefined);
    if (
      set.length !== slackSecretNames.length ||
      clientId === undefined ||
      clientSecret === undefined ||
      signingSecret === undefined ||
      tokenKey === undefined
    ) {
      return yield* startRefused(
        `Set all four Slack secrets (${slackSecretNames.join(", ")}), or none of them.`,
      );
    }
    const tokenKeyBytes = yield* readTokenKeyBytes(Redacted.value(tokenKey)).pipe(
      Effect.catch((invalid) => startRefused(invalid.message)),
    );
    return { clientId, clientSecret, signingSecret, tokenKeyBytes, askReadMarks, botOn };
  });

/** Reads the four secrets, if set (see the top of this file). */
export const readSlackSetUp = Effect.gen(function* () {
  const values: Array<Option.Option<Redacted.Redacted>> = [];
  for (const name of slackSecretNames) {
    values.push(yield* Config.option(Config.Redacted(name)));
  }
  const askReadMarks = yield* askReadMarksOf(
    yield* Config.option(Config.String(readMarksConfigName)),
  );
  const botOn = yield* botOnOf(yield* Config.option(Config.String(botConfigName)));
  return yield* slackSetUpOf(values, askReadMarks, botOn);
});

import { Config, Effect, Option, Redacted } from "effect";
import type { SlackSetUp } from "../Slack.ts";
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
 */

export const slackSecretNames = [
  "SLACK_CLIENT_ID",
  "SLACK_CLIENT_SECRET",
  "SLACK_SIGNING_SECRET",
  tokenKeyConfigName,
] as const;

/** Some secrets are set and some are not, or the key is not 32 bytes. */
const startRefused = (sentence: string) => Effect.die(new Error(sentence));

/** `SlackSetUp` from the four secrets' values, or `undefined` when none is set. */
export const slackSetUpOf = (
  values: ReadonlyArray<Option.Option<Redacted.Redacted>>,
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
    return { clientId, clientSecret, signingSecret, tokenKeyBytes };
  });

/** Reads the four secrets, if set (see the top of this file). */
export const readSlackSetUp = Effect.gen(function* () {
  const values: Array<Option.Option<Redacted.Redacted>> = [];
  for (const name of slackSecretNames) {
    values.push(yield* Config.option(Config.Redacted(name)));
  }
  return yield* slackSetUpOf(values);
});

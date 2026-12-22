import { Config, Effect, Option, Redacted } from "effect";
import type { SlackSetUp } from "./slackTypes.ts";
import {
  currentTokenKeyVersion,
  readTokenKeyringBytes,
  singleKeyringBytes,
  tokenKeyConfigName,
  tokenKeysConfigName,
  tokenKeyVersionConfigName,
  type TokenKeyringBytes,
} from "./slackTokens.ts";

/**
 * The Slack app's secrets, from Infisical (see `alchemy.run.ts`), read
 * like the sign-in secrets in `Server.ts`: reading a Config binds it to
 * the Worker as a secret, so only a Worker with a database gets them.
 * `docs/operations/slack-app.md` says where each comes from.
 *
 * Unlike the sign-in secrets they are optional, all together: without
 * them the server runs as before and its Slack page says Slack is not set
 * up, so a developer with no Slack app of their own is not stopped. Some
 * but not all of them, or an invalid token key or keyring, stops the
 * start with a sentence that names the problem and never a value.
 *
 * Token encryption keys can be provided either as a versioned keyring
 * (`SLACK_TOKEN_ENCRYPTION_KEYS` + `SLACK_TOKEN_ENCRYPTION_KEY_VERSION`)
 * or as the single fallback `SLACK_TOKEN_ENCRYPTION_KEY` mapped to version 1.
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

/** Some secrets are set and some are not, or the key/keyring is invalid. */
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

/** Normalizes a {@link SlackSetUp} into its {@link TokenKeyringBytes}. */
export const tokenKeyringOf = (setUp: SlackSetUp): TokenKeyringBytes => {
  const activeVersion = setUp.tokenKeyVersion ?? currentTokenKeyVersion;
  if (setUp.tokenKeys !== undefined) {
    return { activeVersion, keys: setUp.tokenKeys };
  }
  return singleKeyringBytes(setUp.tokenKeyBytes, activeVersion);
};

export interface SlackSetUpKeyringOptions {
  readonly tokenKeys?: Option.Option<Redacted.Redacted>;
  readonly tokenKeyVersion?: Option.Option<string>;
}

/**
 * `SlackSetUp` from the Slack secrets and optional versioned keyring settings,
 * or `undefined` when none is set.
 */
export const slackSetUpOf = (
  values: ReadonlyArray<Option.Option<Redacted.Redacted>>,
  askReadMarks = true,
  botOn = false,
  keyringOptions?: SlackSetUpKeyringOptions,
): Effect.Effect<SlackSetUp | undefined> =>
  Effect.gen(function* () {
    const clientIdOption = values[0] ?? Option.none();
    const clientSecretOption = values[1] ?? Option.none();
    const signingSecretOption = values[2] ?? Option.none();
    const legacyTokenKeyOption = values[3] ?? Option.none();
    const tokenKeysOption = keyringOptions?.tokenKeys ?? Option.none();
    const tokenKeyVersionOption = keyringOptions?.tokenKeyVersion ?? Option.none();

    const anyConfigured =
      Option.isSome(clientIdOption) ||
      Option.isSome(clientSecretOption) ||
      Option.isSome(signingSecretOption) ||
      Option.isSome(legacyTokenKeyOption) ||
      Option.isSome(tokenKeysOption) ||
      Option.isSome(tokenKeyVersionOption);

    if (!anyConfigured) {
      return undefined;
    }

    const clientId = Option.getOrUndefined(clientIdOption);
    const clientSecret = Option.getOrUndefined(clientSecretOption);
    const signingSecret = Option.getOrUndefined(signingSecretOption);
    const hasKeySetting = Option.isSome(legacyTokenKeyOption) || Option.isSome(tokenKeysOption);

    if (
      clientId === undefined ||
      clientSecret === undefined ||
      signingSecret === undefined ||
      !hasKeySetting
    ) {
      return yield* startRefused(
        `Set all four Slack secrets (${slackSecretNames.join(", ")}), or ${tokenKeysConfigName} with ${tokenKeyVersionConfigName}, or none of them.`,
      );
    }

    const keyring = yield* readTokenKeyringBytes({
      legacyKey: Option.map(legacyTokenKeyOption, Redacted.value),
      keys: Option.map(tokenKeysOption, Redacted.value),
      activeVersion: tokenKeyVersionOption,
    }).pipe(Effect.catch((invalid) => startRefused(invalid.message)));

    const tokenKeyBytes = keyring.keys.get(keyring.activeVersion);
    if (tokenKeyBytes === undefined) {
      return yield* startRefused(
        `${tokenKeyVersionConfigName} (${keyring.activeVersion}) is not present in ${tokenKeysConfigName}.`,
      );
    }

    return {
      clientId,
      clientSecret,
      signingSecret,
      tokenKeyBytes,
      tokenKeyVersion: keyring.activeVersion,
      tokenKeys: keyring.keys,
      askReadMarks,
      botOn,
    };
  });

/** Reads the Slack secrets and optional keyring settings, if set (see the top of this file). */
export const readSlackSetUp = Effect.gen(function* () {
  const values: Array<Option.Option<Redacted.Redacted>> = [];
  for (const name of slackSecretNames) {
    values.push(yield* Config.option(Config.Redacted(name)));
  }
  const tokenKeys = yield* Config.option(Config.Redacted(tokenKeysConfigName));
  const tokenKeyVersion = yield* Config.option(Config.String(tokenKeyVersionConfigName));
  const askReadMarks = yield* askReadMarksOf(
    yield* Config.option(Config.String(readMarksConfigName)),
  );
  const botOn = yield* botOnOf(yield* Config.option(Config.String(botConfigName)));
  return yield* slackSetUpOf(values, askReadMarks, botOn, { tokenKeys, tokenKeyVersion });
});

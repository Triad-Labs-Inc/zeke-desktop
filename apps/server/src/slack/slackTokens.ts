import type { EncryptedSlackToken } from "@zeke/db";
import { Effect, Schema } from "effect";

/**
 * Slack tokens, encrypted before they reach Postgres (design decision 4):
 * AES-256-GCM through Web Crypto, under the 32-byte key in
 * `SLACK_TOKEN_ENCRYPTION_KEY`, with a random 12-byte IV per encryption.
 * The additional data binds a ciphertext to its row: a person's user
 * token to the workspace and the person, the Zeke Sync bot's token to the
 * workspace and the Slack team, each under its own prefix, so one copied
 * to another row, or read as the other kind, fails to decrypt. The key's
 * version is stored beside each ciphertext, so a later key can be added
 * without losing the tokens stored under this one.
 *
 * Nothing here ever logs or answers a token or the key: a key that is not
 * 32 bytes fails with a fixed sentence, and a ciphertext that does not
 * decrypt with a tag only.
 */

/** The version of the one key there is so far, stored with each token. */
export const currentTokenKeyVersion = 1;

/** The setting that holds the key. */
export const tokenKeyConfigName = "SLACK_TOKEN_ENCRYPTION_KEY";

/** The key could not be read as 32 bytes. Its message never quotes the value. */
export class SlackTokenKeyInvalid extends Schema.TaggedError<
  SlackTokenKeyInvalid,
  { readonly brand: unique symbol }
>()("SlackTokenKeyInvalid", { message: Schema.String }) {}

/** A stored token did not decrypt: another key, another row, or damaged bytes. */
export class SlackTokenUnreadable extends Schema.TaggedError<
  SlackTokenUnreadable,
  { readonly brand: unique symbol }
>()("SlackTokenUnreadable", {}) {}

const keyInvalid = new SlackTokenKeyInvalid({
  message: `${tokenKeyConfigName} must be 32 random bytes, written as base64 (44 characters, as \`openssl rand -base64 32\` prints) or as 64 hex characters.`,
});

const fromHex = (text: string) => {
  const bytes = new Uint8Array(text.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(text.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
};

const fromBase64 = (text: string): Uint8Array | undefined => {
  const standard = text.replaceAll("-", "+").replaceAll("_", "/");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(standard)) {
    return undefined;
  }
  try {
    const binary = atob(standard);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return undefined;
  }
};

/**
 * The key's 32 bytes, from the setting's text: 64 hex characters, or
 * base64 (standard or URL-safe). Anything else fails with
 * {@link SlackTokenKeyInvalid}, whose message names the setting and never
 * the value.
 */
export const readTokenKeyBytes = (
  text: string,
): Effect.Effect<Uint8Array, SlackTokenKeyInvalid> => {
  const trimmed = text.trim();
  const bytes = /^[0-9a-f]{64}$/i.test(trimmed) ? fromHex(trimmed) : fromBase64(trimmed);
  return bytes !== undefined && bytes.length === 32
    ? Effect.succeed(bytes)
    : Effect.fail(keyInvalid);
};

/**
 * The key as Web Crypto holds it. Written from `importKey`'s own type, so
 * it reads the same with or without the DOM's types (the Stack's
 * type-check has only Node's).
 */
export type TokenKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** The key as Web Crypto takes it: AES-GCM, for encrypting and decrypting only. */
export const importTokenKey = (bytes: Uint8Array): Promise<TokenKey> =>
  crypto.subtle.importKey("raw", new Uint8Array(bytes), "AES-GCM", false, ["encrypt", "decrypt"]);

/** A person's user token: the workspace and the person whose row it may be stored in. */
export interface UserTokenOwner {
  readonly kind?: "user";
  readonly workspaceId: string;
  readonly userId: string;
}

/** The Zeke Sync bot's token: the workspace and the Slack team it was granted for. */
export interface BotTokenOwner {
  readonly kind: "bot";
  readonly workspaceId: string;
  readonly slackTeamId: string;
}

/** Whose token it is: the row it may be stored in. */
export type TokenOwner = UserTokenOwner | BotTokenOwner;

/** The additional data that binds a ciphertext to its row. */
export const tokenAdditionalData = (owner: TokenOwner) =>
  new TextEncoder().encode(
    owner.kind === "bot"
      ? `slack-bot-token:v1:${owner.workspaceId}:${owner.slackTeamId}`
      : `slack-token:v1:${owner.workspaceId}:${owner.userId}`,
  );

/** Encrypts `token` for the row of `owner`, with a fresh IV. */
export const encryptToken = (
  key: TokenKey,
  token: string,
  owner: TokenOwner,
): Effect.Effect<EncryptedSlackToken> =>
  Effect.gen(function* () {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = yield* Effect.promise(() =>
      crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: tokenAdditionalData(owner) },
        key,
        new TextEncoder().encode(token),
      ),
    );
    return { ciphertext: new Uint8Array(ciphertext), iv, keyVersion: currentTokenKeyVersion };
  });

/**
 * Decrypts a token stored for the row of `owner`. Fails with
 * {@link SlackTokenUnreadable} for another key version, another row's
 * ciphertext, or damaged bytes.
 */
export const decryptToken = (
  key: TokenKey,
  stored: EncryptedSlackToken,
  owner: TokenOwner,
): Effect.Effect<string, SlackTokenUnreadable> =>
  stored.keyVersion !== currentTokenKeyVersion
    ? Effect.fail(new SlackTokenUnreadable())
    : Effect.tryPromise({
        try: () =>
          crypto.subtle.decrypt(
            {
              name: "AES-GCM",
              iv: new Uint8Array(stored.iv),
              additionalData: tokenAdditionalData(owner),
            },
            key,
            new Uint8Array(stored.ciphertext),
          ),
        catch: () => new SlackTokenUnreadable(),
      }).pipe(Effect.map((plain) => new TextDecoder().decode(plain)));

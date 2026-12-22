import type { EncryptedSlackToken } from "@zeke/db";
import { Effect, Option, Schema } from "effect";

/**
 * Slack tokens, encrypted before they reach Postgres (design decision 4):
 * AES-256-GCM through Web Crypto, under a versioned 32-byte keyring
 * (`SLACK_TOKEN_ENCRYPTION_KEYS` + `SLACK_TOKEN_ENCRYPTION_KEY_VERSION`, or
 * the single-key fallback `SLACK_TOKEN_ENCRYPTION_KEY` as version 1), with a
 * random 12-byte IV per encryption.
 * The additional data binds a ciphertext to its row: a person's user
 * token to the workspace and the person, the Zeke Sync bot's token to the
 * workspace and the Slack team, each under its own prefix, so one copied
 * to another row, or read as the other kind, fails to decrypt. The key's
 * version is stored beside each ciphertext, so later keys can be added
 * without losing the tokens stored under older ones.
 *
 * Nothing here ever logs or answers a token or any key: an invalid key
 * fails with a fixed sentence, and a ciphertext that does not decrypt with
 * a tag only.
 */

/** The default version of the single-key fallback, stored with each token. */
export const currentTokenKeyVersion = 1;

/** The setting that holds the single fallback key (version 1). */
export const tokenKeyConfigName = "SLACK_TOKEN_ENCRYPTION_KEY";

/** The setting that holds a map of key versions to 32-byte keys. */
export const tokenKeysConfigName = "SLACK_TOKEN_ENCRYPTION_KEYS";

/** The setting that selects the active key version for new encryptions. */
export const tokenKeyVersionConfigName = "SLACK_TOKEN_ENCRYPTION_KEY_VERSION";

const maxTokenKeyVersion = 32_767;

/** The key or keyring could not be read. Its message never quotes any key value. */
export class SlackTokenKeyInvalid extends Schema.TaggedError<
  SlackTokenKeyInvalid,
  { readonly brand: unique symbol }
>()("SlackTokenKeyInvalid", { message: Schema.String }) {}

/** A stored token did not decrypt: unknown key version, another key, another row, or damaged bytes. */
export class SlackTokenUnreadable extends Schema.TaggedError<
  SlackTokenUnreadable,
  { readonly brand: unique symbol }
>()("SlackTokenUnreadable", {}) {}

const keyInvalidFor = (settingName: string) =>
  new SlackTokenKeyInvalid({
    message: `${settingName} must be 32 random bytes, written as base64 (44 characters, as \`openssl rand -base64 32\` prints) or as 64 hex characters.`,
  });

const keyInvalid = keyInvalidFor(tokenKeyConfigName);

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

const decodeKeyBytes = (text: string): Uint8Array | undefined => {
  const trimmed = text.trim();
  const bytes = /^[0-9a-f]{64}$/i.test(trimmed) ? fromHex(trimmed) : fromBase64(trimmed);
  return bytes !== undefined && bytes.length === 32 ? bytes : undefined;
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
  const bytes = decodeKeyBytes(text);
  return bytes !== undefined ? Effect.succeed(bytes) : Effect.fail(keyInvalid);
};

/** Parses a positive Postgres `smallint` key version (`1..32767`). */
export const parseTokenKeyVersion = (
  text: string,
  settingName: string = tokenKeyVersionConfigName,
): Effect.Effect<number, SlackTokenKeyInvalid> => {
  const trimmed = text.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    return Effect.fail(
      new SlackTokenKeyInvalid({
        message: `${settingName} must be a whole number between 1 and ${maxTokenKeyVersion}.`,
      }),
    );
  }
  const version = Number(trimmed);
  if (!Number.isSafeInteger(version) || version < 1 || version > maxTokenKeyVersion) {
    return Effect.fail(
      new SlackTokenKeyInvalid({
        message: `${settingName} must be a whole number between 1 and ${maxTokenKeyVersion}.`,
      }),
    );
  }
  return Effect.succeed(version);
};

/** Raw 32-byte keys indexed by version, plus the active version for new writes. */
export interface TokenKeyringBytes {
  readonly activeVersion: number;
  readonly keys: ReadonlyMap<number, Uint8Array>;
}

/** Wraps a single 32-byte key as a single-version keyring. */
export const singleKeyringBytes = (
  bytes: Uint8Array,
  version: number = currentTokenKeyVersion,
): TokenKeyringBytes => ({
  activeVersion: version,
  keys: new Map([[version, bytes]]),
});

const parseKeyringEntries = (
  text: string,
): Effect.Effect<Map<number, Uint8Array>, SlackTokenKeyInvalid> =>
  Effect.gen(function* () {
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      return yield* Effect.fail(
        new SlackTokenKeyInvalid({
          message: `${tokenKeysConfigName} must contain at least one versioned key.`,
        }),
      );
    }

    const keys = new Map<number, Uint8Array>();

    if (trimmed.startsWith("{")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return yield* Effect.fail(
          new SlackTokenKeyInvalid({
            message: `${tokenKeysConfigName} must be a JSON object or comma-separated version=key pairs.`,
          }),
        );
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return yield* Effect.fail(
          new SlackTokenKeyInvalid({
            message: `${tokenKeysConfigName} must be a JSON object mapping version numbers to 32-byte keys.`,
          }),
        );
      }
      for (const [rawVersion, rawKey] of Object.entries(parsed)) {
        const version = yield* parseTokenKeyVersion(rawVersion, tokenKeysConfigName);
        if (typeof rawKey !== "string") {
          return yield* Effect.fail(keyInvalidFor(`${tokenKeysConfigName}[${version}]`));
        }
        const bytes = decodeKeyBytes(rawKey);
        if (bytes === undefined) {
          return yield* Effect.fail(keyInvalidFor(`${tokenKeysConfigName}[${version}]`));
        }
        keys.set(version, bytes);
      }
    } else {
      for (const entry of trimmed.split(",")) {
        const part = entry.trim();
        const separator = part.indexOf("=");
        if (separator <= 0) {
          return yield* Effect.fail(
            new SlackTokenKeyInvalid({
              message: `${tokenKeysConfigName} must be a JSON object or comma-separated version=key pairs.`,
            }),
          );
        }
        const version = yield* parseTokenKeyVersion(part.slice(0, separator), tokenKeysConfigName);
        if (keys.has(version)) {
          return yield* Effect.fail(
            new SlackTokenKeyInvalid({
              message: `${tokenKeysConfigName} contains duplicate key version ${version}.`,
            }),
          );
        }
        const bytes = decodeKeyBytes(part.slice(separator + 1));
        if (bytes === undefined) {
          return yield* Effect.fail(keyInvalidFor(`${tokenKeysConfigName}[${version}]`));
        }
        keys.set(version, bytes);
      }
    }

    if (keys.size === 0) {
      return yield* Effect.fail(
        new SlackTokenKeyInvalid({
          message: `${tokenKeysConfigName} must contain at least one versioned key.`,
        }),
      );
    }
    return keys;
  });

/**
 * Reads a versioned token keyring from `SLACK_TOKEN_ENCRYPTION_KEYS` and
 * `SLACK_TOKEN_ENCRYPTION_KEY_VERSION`, falling back to
 * `SLACK_TOKEN_ENCRYPTION_KEY` as version `1` when `SLACK_TOKEN_ENCRYPTION_KEYS`
 * is unset. Never quotes key material in errors.
 */
export const readTokenKeyringBytes = (input: {
  readonly legacyKey: Option.Option<string>;
  readonly keys: Option.Option<string>;
  readonly activeVersion: Option.Option<string>;
}): Effect.Effect<TokenKeyringBytes, SlackTokenKeyInvalid> =>
  Effect.gen(function* () {
    const keysText = Option.isSome(input.keys) ? input.keys.value.trim() : "";
    if (keysText.length > 0) {
      const keys = yield* parseKeyringEntries(keysText);
      const versionText = Option.isSome(input.activeVersion)
        ? input.activeVersion.value.trim()
        : "";
      if (versionText.length === 0) {
        return yield* Effect.fail(
          new SlackTokenKeyInvalid({
            message: `${tokenKeyVersionConfigName} must be set when ${tokenKeysConfigName} is set.`,
          }),
        );
      }
      const activeVersion = yield* parseTokenKeyVersion(versionText, tokenKeyVersionConfigName);
      if (!keys.has(activeVersion)) {
        return yield* Effect.fail(
          new SlackTokenKeyInvalid({
            message: `${tokenKeyVersionConfigName} (${activeVersion}) is not present in ${tokenKeysConfigName}.`,
          }),
        );
      }
      return { activeVersion, keys };
    }

    if (Option.isNone(input.legacyKey)) {
      return yield* Effect.fail(
        new SlackTokenKeyInvalid({
          message: `Set ${tokenKeyConfigName} or ${tokenKeysConfigName}.`,
        }),
      );
    }

    const bytes = yield* readTokenKeyBytes(input.legacyKey.value);
    const keys = new Map<number, Uint8Array>([[currentTokenKeyVersion, bytes]]);
    const versionText = Option.isSome(input.activeVersion) ? input.activeVersion.value.trim() : "";
    const activeVersion =
      versionText.length > 0
        ? yield* parseTokenKeyVersion(versionText, tokenKeyVersionConfigName)
        : currentTokenKeyVersion;
    if (!keys.has(activeVersion)) {
      return yield* Effect.fail(
        new SlackTokenKeyInvalid({
          message: `${tokenKeyVersionConfigName} (${activeVersion}) is not present in the configured Slack token keyring.`,
        }),
      );
    }
    return { activeVersion, keys };
  });

/**
 * The key as Web Crypto holds it. Written from `importKey`'s own type, so
 * it reads the same with or without the DOM's types (the Stack's
 * type-check has only Node's).
 */
export type TokenKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** Imported Web Crypto keys indexed by version, plus the active version for writes. */
export interface TokenKeyring {
  readonly activeVersion: number;
  readonly keys: ReadonlyMap<number, TokenKey>;
}

/** The key as Web Crypto takes it: AES-GCM, for encrypting and decrypting only. */
export const importTokenKey = (bytes: Uint8Array): Promise<TokenKey> =>
  crypto.subtle.importKey("raw", new Uint8Array(bytes), "AES-GCM", false, ["encrypt", "decrypt"]);

/** Imports every key in `keyring` as a Web Crypto AES-GCM key. */
export const importTokenKeyring = async (keyring: TokenKeyringBytes): Promise<TokenKeyring> => {
  const keys = new Map<number, TokenKey>();
  for (const [version, bytes] of keyring.keys) {
    keys.set(version, await importTokenKey(bytes));
  }
  return { activeVersion: keyring.activeVersion, keys };
};

const isTokenKeyring = (keyOrRing: TokenKey | TokenKeyring): keyOrRing is TokenKeyring =>
  "activeVersion" in keyOrRing && "keys" in keyOrRing;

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

/**
 * Encrypts `token` for the row of `owner`, with a fresh IV. Accepts either a
 * {@link TokenKeyring} (encrypting with `activeVersion`) or a single
 * {@link TokenKey} with an optional `keyVersion` (defaulting to `1`).
 */
export const encryptToken = (
  keyOrRing: TokenKey | TokenKeyring,
  token: string,
  owner: TokenOwner,
  keyVersion: number = currentTokenKeyVersion,
): Effect.Effect<EncryptedSlackToken> =>
  Effect.gen(function* () {
    const version = isTokenKeyring(keyOrRing) ? keyOrRing.activeVersion : keyVersion;
    const key = isTokenKeyring(keyOrRing) ? keyOrRing.keys.get(version) : keyOrRing;
    if (key === undefined) {
      return yield* Effect.die(
        new Error(`Active Slack token key version ${version} is missing from the keyring.`),
      );
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = yield* Effect.promise(() =>
      crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: tokenAdditionalData(owner) },
        key,
        new TextEncoder().encode(token),
      ),
    );
    return { ciphertext: new Uint8Array(ciphertext), iv, keyVersion: version };
  });

/**
 * Decrypts a token stored for the row of `owner`. Accepts either a
 * {@link TokenKeyring} (selecting the key for `stored.keyVersion`) or a single
 * {@link TokenKey} matching `expectedVersion` (defaulting to `1`). Fails with
 * {@link SlackTokenUnreadable} for an unknown key version, another row's
 * ciphertext, or damaged bytes.
 */
export const decryptToken = (
  keyOrRing: TokenKey | TokenKeyring,
  stored: EncryptedSlackToken,
  owner: TokenOwner,
  expectedVersion: number = currentTokenKeyVersion,
): Effect.Effect<string, SlackTokenUnreadable> => {
  const key = isTokenKeyring(keyOrRing)
    ? keyOrRing.keys.get(stored.keyVersion)
    : stored.keyVersion === expectedVersion
      ? keyOrRing
      : undefined;
  if (key === undefined) {
    return Effect.fail(new SlackTokenUnreadable());
  }
  return Effect.tryPromise({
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
};

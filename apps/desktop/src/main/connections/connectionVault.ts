import {
  ConnectionRulesSchema,
  ConnectionServer,
  ConnectionToolGroupSchema,
  ConnectionToolView,
  ConnectionView,
} from "@zeke/shared";
import { connectionLimits } from "@zeke/shared/connectionRules";
import { Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import { createHash } from "node:crypto";
import { readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { TokenCipher } from "../accounts/AccountStore.ts";
import { writePrivateFile } from "../privateFile.ts";
import { fingerprintOfTool, legacyFingerprintOfTool } from "./connectionTools.ts";

/**
 * The file a Zeke account's app connections are kept in, one per account and
 * encrypted whole with the system's keychain: which apps someone uses is private
 * too, not only the sign-ins. Only `ConnectionStore` uses it.
 *
 * Without real encryption (always so on Linux, see `isKeychainEncryption`) nothing
 * is read or written, and connections end with the app.
 *
 * No error or log here says more than which step failed.
 */

/**
 * A sign-in to an app, as whoever signs in keeps it: tokens, client registration,
 * issuer, scopes. The store never looks inside; `version` is that format's own.
 */
export const ConnectionSignIn = Schema.Struct({
  version: Schema.Int,
  data: Schema.JsonObject,
});
export type ConnectionSignIn = typeof ConnectionSignIn.Type;

/** Prints and serializes as `<redacted>`; only `Redacted.value` gives the sign-in. */
export type ConnectionSecrets = Redacted.Redacted<ConnectionSignIn>;

const { fingerprint: Fingerprint, name: ToolName } = ConnectionToolView.fields;

/** A tool as the app last listed it. */
export const ConnectionCatalogTool = Schema.Struct({
  name: ToolName,
  title: ConnectionToolView.fields.title,
  description: ConnectionToolView.fields.description,
  inputSchema: Schema.JsonObject,
  group: ConnectionToolGroupSchema,
  fingerprint: Fingerprint,
});
export type ConnectionCatalogTool = typeof ConnectionCatalogTool.Type;

/** `LocalServerFacts`: paths, arguments and names, and never a value of a variable. */
const LocalServerFactsKept = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      role: Schema.Literals(["program", "interpreter", "script"]),
      path: Schema.String,
      realPath: Schema.String,
      sha256: Schema.String,
    }),
  ),
  args: Schema.Array(Schema.String),
  folder: Schema.String,
  environmentNames: Schema.Array(Schema.String),
  packages: Schema.Array(Schema.Struct({ name: Schema.String, version: Schema.String })),
});

/** Everything about a connection but its sign-in. */
const connectionFields = {
  connectionId: ConnectionView.fields.connectionId,
  appId: ConnectionView.fields.appId,
  name: ConnectionView.fields.name,
  server: ConnectionServer,
  accountLabel: ConnectionView.fields.accountLabel,
  /** Where it may be used. None grants nothing. */
  workspaceIds: ConnectionView.fields.workspaceIds,
  rules: ConnectionRulesSchema,
  /** The fingerprint of each tool the person has seen as it is, by its name. */
  acceptedTools: Schema.Record(Schema.String, Fingerprint),
  /**
   * For a local server, whose tools may read differently in each project: the other versions of a
   * tool that the person has seen, the newest first. A remote app has one, in `acceptedTools`.
   */
  otherAccepted: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Fingerprint))),
  /**
   * Reviewed group per accepted fingerprint, so multi-project variants keep their exact group
   * across restarts without guessing.
   */
  acceptedGroups: Schema.optionalKey(Schema.Record(Fingerprint, ConnectionToolGroupSchema)),
  /**
   * Fingerprints kept in `acceptedTools` only as history markers after a local tool was removed or
   * replaced, so restarts don't mistake them for active reviewed variants in other projects.
   */
  retainedAccepted: Schema.optionalKey(Schema.Array(Fingerprint)),
  catalog: Schema.Array(ConnectionCatalogTool).check(
    Schema.isMaxLength(connectionLimits.maxToolsPerConnection),
  ),
  isOnInNewThreads: Schema.Boolean,
  stillAsksInFullAccess: Schema.Boolean,
  connectedAt: ConnectionView.fields.connectedAt,
  lastUsedAt: ConnectionView.fields.lastUsedAt,
  /** For a local server: the command the person trusted, and when. */
  trust: Schema.NullOr(
    Schema.Struct({ fingerprint: Fingerprint, trustedAt: ConnectionView.fields.connectedAt }),
  ),
  /**
   * For a local server: what the person last said yes to. It outlasts the trust, to be shown
   * beside what it is now, and nothing is started by it.
   */
  lastTrusted: Schema.optionalKey(
    Schema.Struct({
      facts: LocalServerFactsKept,
      trustedAt: ConnectionView.fields.connectedAt,
      /** When Zeke saw that it had changed. */
      endedAt: Schema.NullOr(ConnectionView.fields.connectedAt),
    }),
  ),
  /** Goes up with every change of the sign-in, so an old one never replaces a newer. */
  signInGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
};

export const SavedConnection = Schema.Struct(connectionFields);
export type SavedConnection = typeof SavedConnection.Type;

export interface HeldConnection {
  readonly saved: SavedConnection;
  readonly signIn: ConnectionSecrets | null;
}

/** What the encrypted text holds: version 1. */
const VaultContents = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    /** A file put in another account's place is not that account's. */
    accountId: Schema.String,
    connections: Schema.Array(
      Schema.Struct({ ...connectionFields, signIn: Schema.NullOr(ConnectionSignIn) }),
    ),
  }),
);

const VaultFile = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), encrypted: Schema.String }),
);

const decodeFile = Schema.decodeUnknownOption(VaultFile);
const decodeContents = Schema.decodeUnknownOption(VaultContents);

export class ConnectionStoreFailed extends Schema.TaggedError<
  ConnectionStoreFailed,
  { readonly brand: unique symbol }
>()("ConnectionStoreFailed", {
  operation: Schema.Literals(["read", "write", "encrypt", "set-aside", "delete"]),
}) {}

/** The files, by name. Tests bring their own, or use the real ones in a temporary folder. */
export class ConnectionFiles extends Context.Service<
  ConnectionFiles,
  {
    /** The text, or `undefined` when there is no such file. */
    read(name: string): Effect.Effect<string | undefined, ConnectionStoreFailed>;
    /** Replaces the file in one step, on the disk by the time it returns. */
    write(name: string, contents: string): Effect.Effect<void, ConnectionStoreFailed>;
    /** Renames an unreadable file, so it is kept but no longer read. */
    setAside(name: string): Effect.Effect<void, ConnectionStoreFailed>;
    /**
     * Deletes the file and every copy of it: ones set aside, and what a crash left half written.
     * When that fails, the next `read`, also after a restart, deletes it rather than answer it.
     */
    remove(name: string): Effect.Effect<void, ConnectionStoreFailed>;
  }
>()("@zeke/desktop/ConnectionFiles") {}

const isMissing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

const orMissing = async <A>(work: Promise<A>): Promise<A | undefined> => {
  try {
    return await work;
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }
    throw error;
  }
};

const attempt = <A>(operation: ConnectionStoreFailed["operation"], work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: () => new ConnectionStoreFailed({ operation }) });

export const nodeConnectionFiles = (folder: string) => {
  const deleteBeside = async (name: string, isCopy: (file: string) => boolean) => {
    const files = (await orMissing(readdir(folder))) ?? [];
    await Promise.all(
      files
        .filter((file) => file.startsWith(`${name}.`) && isCopy(file))
        .map((file) => rm(path.join(folder, file), { force: true })),
    );
  };
  const markOf = (name: string) => path.join(folder, `${name}.deleted`);
  const remove = async (name: string) => {
    try {
      await rm(path.join(folder, name), { force: true });
      // The mark is one of these. It has to outlast the file, so it goes after it.
      await deleteBeside(name, () => true);
    } catch (error) {
      await writePrivateFile(markOf(name), "", { isDurable: true }).catch(() => {});
      throw error;
    }
  };
  const finishRemove = async (name: string) => {
    if ((await orMissing(stat(markOf(name)))) !== undefined) {
      await remove(name);
    }
  };
  return Layer.succeed(
    ConnectionFiles,
    ConnectionFiles.of({
      read: (name) =>
        attempt("read", async () => {
          await finishRemove(name);
          // What a crash in the middle of a write left; its change was never answered for.
          await deleteBeside(name, (file) => file.endsWith(".tmp")).catch(() => {});
          return orMissing(readFile(path.join(folder, name), "utf8"));
        }),
      write: (name, contents) =>
        attempt("write", async () => {
          // Or the mark would delete this one.
          await finishRemove(name);
          await writePrivateFile(path.join(folder, name), contents, { isDurable: true });
        }),
      setAside: (name) =>
        attempt("set-aside", () => {
          const filePath = path.join(folder, name);
          return rename(filePath, `${filePath}.unreadable-${Date.now()}`);
        }),
      remove: (name) => attempt("delete", () => remove(name)),
    }),
  );
};

export const connectionFileName = (accountId: string) =>
  `${createHash("sha256").update(`connections\0${accountId}`).digest("hex").slice(0, 32)}.json`;

/**
 * Upgrades legacy 3-field tool fingerprints in memory when both the saved catalog entry's
 * fingerprint and group match. Keeps the legacy 3-field hash in `acceptedTools` and adds the
 * new 4-field hash to `otherAccepted` (with its group in `acceptedGroups`), and does not rewrite
 * the vault file on load — so unchanged tools keep their review in this build AND remain valid
 * if the user rolls back to an earlier build.
 */
const migrateLegacyFingerprints = (saved: SavedConnection): SavedConnection => {
  const remap = new Map<
    string,
    { readonly old: string; readonly next: string; readonly group: ConnectionCatalogTool["group"] }
  >();
  const catalog = saved.catalog.map((tool) => {
    const legacy = legacyFingerprintOfTool(tool);
    if (tool.fingerprint !== legacy) return tool;
    const next = fingerprintOfTool(tool);
    remap.set(tool.name, { old: legacy, next, group: tool.group });
    return { ...tool, fingerprint: next };
  });
  if (remap.size === 0) return saved;
  const otherAccepted: Record<string, Array<string>> = Object.fromEntries(
    Object.entries(saved.otherAccepted ?? {}).map(([name, fps]) => [name, [...fps]]),
  );
  const acceptedGroups: Record<string, ConnectionCatalogTool["group"]> = {
    ...saved.acceptedGroups,
  };
  for (const [name, { old, next, group }] of remap) {
    const isAccepted =
      saved.acceptedTools[name] === old || (otherAccepted[name]?.includes(old) ?? false);
    if (!isAccepted) continue;
    const list = (otherAccepted[name] ??= []);
    if (!list.includes(next)) list.unshift(next);
    acceptedGroups[next] = group;
  }
  return {
    ...saved,
    catalog,
    ...(Object.keys(otherAccepted).length > 0 ? { otherAccepted } : {}),
    ...(Object.keys(acceptedGroups).length > 0 ? { acceptedGroups } : {}),
  };
};

export const openConnectionVault = Effect.gen(function* () {
  const cipher = yield* TokenCipher;
  const files = yield* ConnectionFiles;
  const encrypts = yield* cipher.isAvailable;

  const save = (accountId: string, held: ReadonlyArray<HeldConnection>) =>
    Effect.gen(function* () {
      if (!encrypts) {
        return;
      }
      const plainText = JSON.stringify({
        version: 1,
        accountId,
        connections: held.map(({ saved, signIn }) => ({
          ...saved,
          signIn: signIn === null ? null : Redacted.value(signIn),
        })),
      });
      const encrypted = yield* cipher
        .encrypt(plainText)
        .pipe(Effect.mapError(() => new ConnectionStoreFailed({ operation: "encrypt" })));
      yield* files.write(
        connectionFileName(accountId),
        JSON.stringify({ version: 1, encrypted } satisfies typeof VaultFile.Type),
      );
    });

  const readContents = (accountId: string, text: string) =>
    Effect.gen(function* () {
      const file = decodeFile(text);
      if (Option.isNone(file)) {
        return undefined;
      }
      const decrypted = yield* cipher.decrypt(file.value.encrypted).pipe(Effect.option);
      if (Option.isNone(decrypted)) {
        return undefined;
      }
      const contents = decodeContents(decrypted.value.plainText);
      return Option.isSome(contents) && contents.value.accountId === accountId
        ? {
            connections: contents.value.connections,
            shouldReEncrypt: decrypted.value.shouldReEncrypt,
          }
        : undefined;
    });

  /** Fails when the file is there but can be neither read nor set aside, so nothing writes over it. */
  const load = (
    accountId: string,
  ): Effect.Effect<ReadonlyArray<HeldConnection>, ConnectionStoreFailed> =>
    Effect.gen(function* () {
      if (!encrypts) {
        return [];
      }
      const name = connectionFileName(accountId);
      const text = yield* files.read(name);
      if (text === undefined) {
        return [];
      }
      const contents = yield* readContents(accountId, text);
      if (contents === undefined) {
        yield* files.setAside(name);
        yield* Effect.logWarning(
          "An account's saved app connections were unreadable; the file was set aside.",
        );
        return [];
      }
      const held = contents.connections.map(({ signIn, ...raw }) => ({
        saved: migrateLegacyFingerprints(raw),
        signIn: signIn === null ? null : Redacted.make(signIn),
      }));
      if (contents.shouldReEncrypt) {
        // The old text still decrypts, so failing costs nothing.
        yield* save(accountId, held).pipe(
          Effect.catch(() =>
            Effect.logWarning("Saved app connections could not be encrypted again."),
          ),
        );
      }
      return held;
    });

  return {
    /** Nothing is on the disk: connections last until the app quits. */
    endsWithApp: !encrypts,
    load,
    save,
    /** Also without encryption this run: an earlier run may have had it. */
    remove: (accountId: string) => files.remove(connectionFileName(accountId)),
  };
});

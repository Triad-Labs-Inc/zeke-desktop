import { MessageDraftId } from "@zeke/shared";
import { draftKeyOf } from "@zeke/shared/draftKeys";
import { Effect, Option, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import {
  type DraftBook,
  emptyDraftBook,
  type HeldDraft,
  type NamedDraft,
  withWorkspaces,
} from "../drafts/draftBook.ts";
import { writePrivateFileSync } from "../privateFile.ts";
import { draftFileName } from "./cacheFiles.ts";
import { toUnsentMessages, toUnsentRow } from "./unsentRows.ts";

/**
 * Each account's drafts ({@link DraftBook}), in memory and in a file of
 * their own beside its cache file (`draftFileName`). Not in the cache file:
 * that one is a copy of the server's which may be thrown away, and a draft
 * can be words only this computer has.
 *
 * The file is replaced whole, before the call answers, so whatever was kept
 * outlives a crash of the app. The caller keeps the writes few: the window
 * waits for a pause in typing, and a round of calls to the server is one
 * write (`note`). A write that fails is tried again until it goes.
 *
 * It also holds the queue of unsent messages while the queue's own file, in
 * the cache, could not be written: the cache puts them in here and takes
 * them out (`withQueue`), and back into the queue at the next start.
 *
 * The file goes with the account's others when the person signs out or
 * removes the account (`cacheFiles.ts`), and a workspace's drafts when they
 * are no longer in it: a box still on screen then can't bring one back. When
 * the sign-in is lost without them choosing it, their drafts stay on this
 * computer, as unsent messages do, and show again once the same account
 * signs in.
 *
 * Logs are fixed sentences: never an id, a path or a word of a draft.
 */
export interface DraftKeeper {
  readonly of: (accountId: string) => Effect.Effect<DraftBook>;
  /**
   * Makes `update` of the account's drafts; answers whether they are on the
   * disk after it. One that changes nothing writes nothing.
   */
  readonly change: (
    accountId: string,
    update: (book: DraftBook) => DraftBook,
  ) => Effect.Effect<boolean>;
  /**
   * Makes `update` in memory alone, for the next write to take to the disk;
   * answers whether it changed anything.
   */
  readonly note: (
    accountId: string,
    update: (book: DraftBook) => DraftBook,
  ) => Effect.Effect<boolean>;
  /** Puts what the disk lacks there; answers whether it lacks nothing now. */
  readonly write: (accountId: string) => Effect.Effect<boolean>;
  /** Puts what the disk lacks of every account there, as far as it takes it: for a quit, which waits for nothing. */
  readonly writeAll: Effect.Effect<void>;
  /** Runs `follower` after every change, with the drafts before and after it. */
  readonly follow: (
    follower: (accountId: string, before: DraftBook, after: DraftBook) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
}

/** What `Cache.ts` calls as an account or a workspace comes and goes. */
export interface DraftKeeperLife extends DraftKeeper {
  /** The account's workspaces are these: drafts of any other go, and none is taken. */
  readonly keepOnlyWorkspaces: (
    accountId: string,
    workspaceIds: ReadonlySet<string>,
  ) => Effect.Effect<void>;
  readonly leaveWorkspace: (accountId: string, workspaceId: string) => Effect.Effect<void>;
  /** The account is signed out (`isSignedOut` says so by now): nothing of it is left in memory. */
  readonly forget: (accountId: string) => Effect.Effect<void>;
}

/** The version of the file's form: one with a higher number is a newer app's, and is left alone. */
const fileVersion = 1;

/** How long after a write that failed it is tried again. */
const writeRetryPause = "10 seconds";

/** A time of the file. One that does not read is given up for `fallback`, not the words with it. */
const timeOr = <Fallback>(value: unknown, fallback: Fallback) => {
  const millis = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(millis) ? fallback : new Date(millis).toISOString();
};

const boxFields = {
  workspaceId: Schema.String,
  channelId: Schema.String,
  parentMessageId: Schema.NullOr(Schema.String),
  draftId: Schema.String,
};
const decodeDraft = Schema.decodeUnknownOption(
  Schema.Struct({
    ...boxFields,
    text: Schema.String,
    picked: Schema.Array(
      Schema.Struct({
        userId: Schema.String,
        name: Schema.String,
        slack: Schema.optionalKey(Schema.Literal(true)),
      }),
    ),
    changedAt: Schema.optionalKey(Schema.Unknown),
    savedAt: Schema.optionalKey(Schema.Unknown),
    isAhead: Schema.Boolean,
  }),
);
const isDraftId = Schema.is(MessageDraftId);
const decodeEnded = Schema.decodeUnknownOption(Schema.Struct(boxFields));
const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Number,
      drafts: Schema.optionalKey(Schema.Unknown),
      ended: Schema.optionalKey(Schema.Unknown),
      messages: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);

const decodeRow = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite, Schema.Null])),
);

/** The entries of a list of the file that read; one that does not costs only itself. */
const readAll = <Read>(list: unknown, decode: (entry: unknown) => Option.Option<Read>) =>
  Array.isArray(list) ? list.flatMap((entry) => Option.toArray(decode(entry))) : [];

/** The drafts in `contents`; `undefined` when nothing of it reads. Throws for a newer app's. */
const readBook = (accountId: string, contents: string): DraftBook | undefined => {
  const file = Option.getOrUndefined(decodeFile(contents));
  if (file === undefined) {
    return undefined;
  }
  if (file.version > fileVersion) {
    throw new Error("The drafts file is of a newer version.");
  }
  const drafts = readAll(file.drafts, decodeDraft).map((draft): HeldDraft => ({
    ...draft,
    accountId,
    // One the server could never take, in a damaged file, would keep the others from it too.
    draftId: isDraftId(draft.draftId) ? draft.draftId : randomUUID(),
    formerIds: [],
    changedAt: timeOr(draft.changedAt, new Date(0).toISOString()),
    savedAt: timeOr(draft.savedAt, null),
    mayBeOnServer: true,
  }));
  return {
    drafts: new Map(drafts.map((draft) => [draftKeyOf(draft), draft])),
    ended: readAll(file.ended, decodeEnded).map((ended): NamedDraft => ({ ...ended, accountId })),
    messages: toUnsentMessages(readAll(file.messages, decodeRow), accountId),
  };
};

/** Without what only a run knows, and the account: the file is named after it. */
const writeBook = ({ drafts, ended, messages }: DraftBook) =>
  JSON.stringify({
    version: fileVersion,
    drafts: [...drafts.values()].map(
      ({ accountId: _accountId, formerIds: _formerIds, mayBeOnServer: _mayBe, ...draft }) => draft,
    ),
    ended: ended.map(({ accountId: _accountId, ...named }) => named),
    messages: messages.map(toUnsentRow),
  });

const isMissing = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

interface Held {
  readonly book: DraftBook;
  /** The file is a newer app's, or could not be read and may hold drafts: it is left as it is. */
  readonly isFileLeft: boolean;
}

/**
 * `folder` is the cache's; without one (tests), drafts live in memory for
 * the run. `isSignedOut` says of an account that the person signed out or
 * removed it: nothing is kept for it, and its file is the cache's to delete,
 * until it signs in again and the old file is gone.
 */
export const makeDraftKeeper = (
  folder: string | undefined,
  isSignedOut: (accountId: string) => boolean,
) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const held = new Map<string, Held>();
    const followers: Array<Parameters<DraftKeeper["follow"]>[0]> = [];
    /** Whether an account is in a workspace, as far as this run was told. */
    const isIn = new Map<string, (workspaceId: string) => boolean>();
    /** The accounts with changes the disk lacks. */
    const unwritten = new Set<string>();
    let isRetrying = false;

    const read = (accountId: string): Effect.Effect<Held> =>
      Effect.gen(function* () {
        const known = held.get(accountId);
        if (known !== undefined) {
          return known;
        }
        let first: Held = { book: emptyDraftBook, isFileLeft: false };
        if (isSignedOut(accountId)) {
          return first;
        }
        if (folder !== undefined) {
          try {
            const contents = readFileSync(path.join(folder, draftFileName(accountId)), "utf8");
            const book = readBook(accountId, contents);
            if (book === undefined) {
              yield* Effect.logWarning("The drafts file could not be understood; it starts anew.");
            } else {
              first = { book, isFileLeft: false };
            }
          } catch (error) {
            if (!isMissing(error)) {
              first = { book: emptyDraftBook, isFileLeft: true };
              yield* Effect.logWarning(
                "The drafts file could not be read, or is a newer Zeke's; drafts are not kept on the disk this run.",
              );
            }
          }
        }
        held.set(accountId, first);
        return first;
      });

    /** Whether the file has every change now. */
    const isWritten = (accountId: string) =>
      !unwritten.has(accountId) &&
      held.get(accountId)?.isFileLeft !== true &&
      !isSignedOut(accountId);

    /** Writes the changes the file lacks: whether it has them all now. A file with nothing to hold goes. */
    const writeFile = (accountId: string) => {
      const now = held.get(accountId);
      if (now === undefined || !unwritten.has(accountId)) {
        return isWritten(accountId);
      }
      if (folder === undefined) {
        unwritten.delete(accountId);
        return true;
      }
      const filePath = path.join(folder, draftFileName(accountId));
      const { drafts, ended, messages } = now.book;
      try {
        if (drafts.size + ended.length + messages.length === 0) {
          // Tried again a few times: another program may hold it for a moment (Windows).
          rmSync(filePath, { force: true, maxRetries: 3, retryDelay: 20 });
        } else {
          writePrivateFileSync(filePath, writeBook(now.book));
        }
        unwritten.delete(accountId);
        return true;
      } catch {
        return false;
      }
    };

    const retry = Effect.gen(function* () {
      do {
        yield* Effect.sleep(writeRetryPause);
      } while (![...unwritten].map(writeFile).every((isDone) => isDone));
      isRetrying = false;
    });

    const write = (accountId: string) =>
      Effect.gen(function* () {
        const isDone = writeFile(accountId);
        if (!isDone && unwritten.has(accountId) && !isRetrying) {
          isRetrying = true;
          yield* Effect.logWarning("The drafts could not be written to the disk.");
          yield* Effect.forkIn(retry, scope);
        }
        return isDone;
      });

    const tell = (accountId: string, before: DraftBook, after: DraftBook) =>
      Effect.forEach(followers, (follower) => follower(accountId, before, after), {
        discard: true,
      });

    const note: DraftKeeper["note"] = (accountId, update) =>
      Effect.gen(function* () {
        const { book: before, isFileLeft } = yield* read(accountId);
        if (isSignedOut(accountId)) {
          return false;
        }
        const after = withWorkspaces(update(before), isIn.get(accountId) ?? (() => true));
        if (after === before) {
          return false;
        }
        held.set(accountId, { book: after, isFileLeft });
        if (!isFileLeft) {
          unwritten.add(accountId);
        }
        yield* tell(accountId, before, after);
        return true;
      });

    const change: DraftKeeper["change"] = (accountId, update) =>
      Effect.flatMap(note(accountId, update), (isChanged) =>
        isChanged ? write(accountId) : Effect.sync(() => isWritten(accountId)),
      );

    const keeper: DraftKeeperLife = {
      of: (accountId) => Effect.map(read(accountId), ({ book }) => book),
      change,
      note,
      write,
      writeAll: Effect.sync(() => {
        for (const accountId of unwritten) {
          writeFile(accountId);
        }
      }),
      follow: (follower) =>
        Effect.sync(() => {
          followers.push(follower);
        }),
      keepOnlyWorkspaces: (accountId, workspaceIds) =>
        Effect.suspend(() => {
          isIn.set(accountId, (workspaceId) => workspaceIds.has(workspaceId));
          return Effect.asVoid(change(accountId, (book) => book));
        }),
      leaveWorkspace: (accountId, left) =>
        Effect.suspend(() => {
          const wasIn = isIn.get(accountId) ?? (() => true);
          isIn.set(accountId, (workspaceId) => workspaceId !== left && wasIn(workspaceId));
          return Effect.asVoid(change(accountId, (book) => book));
        }),
      forget: (accountId) =>
        Effect.gen(function* () {
          const before = held.get(accountId)?.book ?? emptyDraftBook;
          held.delete(accountId);
          isIn.delete(accountId);
          unwritten.delete(accountId);
          yield* tell(accountId, before, emptyDraftBook);
        }),
    };
    return keeper;
  });

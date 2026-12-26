import { type DraftPlaceFields, draftKeyOf } from "@zeke/shared/draftKeys";
import { Effect, Option, Schema } from "effect";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import {
  type DraftBook,
  emptyDraftBook,
  type EndedDraft,
  type HeldDraft,
  withWorkspaces,
} from "../drafts/draftBook.ts";
import { writePrivateFileSync } from "../privateFile.ts";
import { cacheFileName } from "./cacheFiles.ts";

/**
 * Each account's drafts ({@link DraftBook}), in memory and in a file of
 * their own beside its cache file, `<hash>.drafts.json`. Not in the cache
 * file: that one is a copy of the server's which may be thrown away, and a
 * draft can be words only this computer has.
 *
 * The file is replaced whole with every change, before the call answers, so
 * whatever was kept outlives a crash of the app. The caller keeps the
 * changes few (the window waits for a pause in typing).
 *
 * The file goes when the person signs out or removes the account, and a
 * workspace's drafts when they leave it or are no longer in it: a box still
 * on screen then can't bring one back. When the sign-in is lost without them choosing it, their drafts stay on this
 * computer, as unsent messages do (`forget` with `keepUnsent`), and show
 * again once the same account signs in.
 *
 * Logs are fixed sentences: never an id, a path or a word of a draft.
 */
export interface DraftKeeper {
  readonly of: (accountId: string) => Effect.Effect<DraftBook>;
  /** Makes `update` of the account's drafts; answers whether they are on the disk after it. */
  readonly change: (
    accountId: string,
    update: (book: DraftBook) => DraftBook,
  ) => Effect.Effect<boolean>;
  /** Runs `follower` after every change, with the drafts before and after it. */
  readonly follow: (
    follower: (accountId: string, before: DraftBook, after: DraftBook) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
}

/** What `Cache.ts` calls as an account or a workspace comes and goes. */
export interface DraftKeeperLife extends DraftKeeper {
  /** The account's workspaces are these: drafts of any other go. */
  readonly keepOnlyWorkspaces: (
    accountId: string,
    workspaceIds: ReadonlySet<string>,
  ) => Effect.Effect<void>;
  readonly leaveWorkspace: (accountId: string, workspaceId: string) => Effect.Effect<void>;
  readonly forget: (accountId: string, keepUnsent: boolean) => Effect.Effect<void>;
  readonly allow: (accountId: string) => Effect.Effect<void>;
}

/** The account's file, in the cache's folder. */
export const draftFileName = (accountId: string) =>
  cacheFileName(accountId).replace(/\.sqlite$/, ".drafts.json");

/** What a write that stopped halfway leaves beside the file (`writePrivateFileSync`). */
const unfinishedWrite = /\.drafts\.json\..+\.tmp$/;

const boxFields = {
  workspaceId: Schema.String,
  channelId: Schema.String,
  parentMessageId: Schema.NullOr(Schema.String),
  draftId: Schema.String,
};
const StoredDraft = Schema.Struct({
  ...boxFields,
  formerIds: Schema.Array(Schema.String),
  text: Schema.String,
  picked: Schema.Array(
    Schema.Struct({
      userId: Schema.String,
      name: Schema.String,
      slack: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  changedAt: Schema.String,
  savedAt: Schema.NullOr(Schema.String),
  isAhead: Schema.Boolean,
  mayBeOnServer: Schema.Boolean,
});
const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      drafts: Schema.Array(Schema.Unknown),
      ended: Schema.Array(Schema.Unknown),
    }),
  ),
);
const decodeDraft = Schema.decodeUnknownOption(StoredDraft);
const decodeEnded = Schema.decodeUnknownOption(Schema.Struct(boxFields));

/** The drafts in `contents`; one that does not read is left out, never the others with it. */
const readBook = (accountId: string, contents: string): DraftBook | undefined => {
  const file = Option.getOrUndefined(decodeFile(contents));
  if (file === undefined) {
    return undefined;
  }
  const own = <Read extends Omit<DraftPlaceFields, "accountId">>(read: Option.Option<Read>) =>
    Option.isSome(read) ? [{ ...read.value, accountId }] : [];
  const drafts = file.drafts.flatMap((each): ReadonlyArray<HeldDraft> => own(decodeDraft(each)));
  return {
    drafts: new Map(drafts.map((draft) => [draftKeyOf(draft), draft])),
    ended: file.ended.flatMap((each): ReadonlyArray<EndedDraft> => own(decodeEnded(each))),
  };
};

/** `accountId` is left out: the file is named after it and holds nobody else's. */
const stored = <Each extends DraftPlaceFields>({ accountId: _accountId, ...rest }: Each) => rest;

const writeBook = ({ drafts, ended }: DraftBook): string => {
  return JSON.stringify({
    version: 1,
    drafts: [...drafts.values()].map(stored),
    ended: ended.map(stored),
  });
};

const isMissing = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

interface Held {
  readonly book: DraftBook;
  /** The file could not be read this run, and may hold drafts: it is left as it is. */
  readonly isUnread: boolean;
}

/** `folder` is the cache's; without one (tests), drafts live in memory for the run. */
export const makeDraftKeeper = (folder: string | undefined): Effect.Effect<DraftKeeperLife> =>
  Effect.sync(() => {
    const held = new Map<string, Held>();
    /** Signed out this run: nothing is kept for them until they sign in again. */
    const forgotten = new Set<string>();
    const followers: Array<Parameters<DraftKeeper["follow"]>[0]> = [];
    /** Each account's workspaces, as last listed, and those it is no longer in. */
    const members = new Map<string, ReadonlySet<string>>();
    const left = new Map<string, Set<string>>();

    if (folder !== undefined) {
      try {
        for (const name of readdirSync(folder)) {
          if (unfinishedWrite.test(name)) {
            rmSync(path.join(folder, name), { force: true });
          }
        }
      } catch {
        // No folder yet, or one the cache will say is out of reach.
      }
    }

    const read = (accountId: string): Effect.Effect<Held> =>
      Effect.gen(function* () {
        const known = held.get(accountId);
        if (known !== undefined) {
          return known;
        }
        let first: Held = { book: emptyDraftBook, isUnread: false };
        if (folder !== undefined && !forgotten.has(accountId)) {
          try {
            const contents = readFileSync(path.join(folder, draftFileName(accountId)), "utf8");
            const book = readBook(accountId, contents);
            first = { book: book ?? emptyDraftBook, isUnread: false };
            if (book === undefined) {
              yield* Effect.logWarning("The drafts file could not be understood; it starts anew.");
            }
          } catch (error) {
            if (!isMissing(error)) {
              first = { book: emptyDraftBook, isUnread: true };
              yield* Effect.logWarning(
                "The drafts file could not be read; drafts are not kept on the disk this run.",
              );
            }
          }
        }
        held.set(accountId, first);
        return first;
      });

    /** Puts `book` on the disk: whether it is there. A file with nothing to hold goes. */
    const write = (accountId: string, book: DraftBook): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (folder === undefined) {
          return true;
        }
        const filePath = path.join(folder, draftFileName(accountId));
        try {
          if (book.drafts.size === 0 && book.ended.length === 0) {
            // Tried again a few times: another program may hold it for a moment (Windows).
            rmSync(filePath, { force: true, maxRetries: 3, retryDelay: 20 });
          } else {
            writePrivateFileSync(filePath, writeBook(book));
          }
          return true;
        } catch {
          yield* Effect.logWarning("The drafts could not be written to the disk.");
          return false;
        }
      });

    /** The accounts whose latest change is not on the disk. */
    const notOnDisk = new Set<string>();

    const change: DraftKeeper["change"] = (accountId, update) =>
      Effect.gen(function* () {
        if (forgotten.has(accountId)) {
          return false;
        }
        const { book: before, isUnread } = yield* read(accountId);
        const gone = left.get(accountId);
        const updated = update(before);
        const after =
          gone === undefined || gone.size === 0
            ? updated
            : withWorkspaces(updated, (workspaceId) => !gone.has(workspaceId));
        if (after === before && !notOnDisk.has(accountId)) {
          return !isUnread;
        }
        held.set(accountId, { book: after, isUnread });
        const onDisk = !isUnread && (yield* write(accountId, after));
        if (onDisk) {
          notOnDisk.delete(accountId);
        } else {
          notOnDisk.add(accountId);
        }
        if (after !== before) {
          yield* Effect.forEach(followers, (follower) => follower(accountId, before, after), {
            discard: true,
          });
        }
        return onDisk;
      });

    return {
      of: (accountId) => Effect.map(read(accountId), ({ book }) => book),
      change,
      follow: (follower) =>
        Effect.sync(() => {
          followers.push(follower);
        }),
      keepOnlyWorkspaces: (accountId, workspaceIds) =>
        Effect.gen(function* () {
          const gone = left.get(accountId) ?? new Set<string>();
          for (const workspaceId of members.get(accountId) ?? []) {
            gone.add(workspaceId);
          }
          for (const workspaceId of workspaceIds) {
            gone.delete(workspaceId);
          }
          left.set(accountId, gone);
          members.set(accountId, new Set(workspaceIds));
          yield* change(accountId, (book) =>
            withWorkspaces(book, (workspaceId) => workspaceIds.has(workspaceId)),
          );
        }),
      leaveWorkspace: (accountId, workspaceId) =>
        Effect.gen(function* () {
          left.set(accountId, (left.get(accountId) ?? new Set<string>()).add(workspaceId));
          yield* change(accountId, (book) => book);
        }),
      forget: (accountId, keepUnsent) =>
        Effect.gen(function* () {
          if (keepUnsent) {
            return;
          }
          yield* change(accountId, () => emptyDraftBook);
          forgotten.add(accountId);
          held.delete(accountId);
          notOnDisk.delete(accountId);
          // Also a file that could not be read.
          yield* write(accountId, emptyDraftBook);
        }),
      allow: (accountId) =>
        Effect.sync(() => {
          forgotten.delete(accountId);
        }),
    };
  });

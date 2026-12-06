import { AccountId, WorkspaceId } from "@zeke/shared";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { readFile } from "node:fs/promises";
import { writePrivateFile } from "../privateFile.ts";

/**
 * The small file that remembers which account is active and which workspace
 * the person last viewed in each account, so the app opens on it next time
 * and switching accounts restores each account's last workspace. It holds
 * only account and workspace ids, nothing secret, so it is plain JSON. It is
 * written whole, in one step (`writePrivateFile`).
 *
 * `SelectionFile` reads and writes the text; tests use an in-memory one.
 */

export interface RememberedSelection {
  /** The active account id, or `null` when none is remembered. */
  readonly activeAccountId: string | null;
  /** The last selected workspace id per account id. */
  readonly workspaceByAccount: Readonly<Record<string, string>>;
}

export const emptyRememberedSelection: RememberedSelection = {
  activeAccountId: null,
  workspaceByAccount: {},
};

export class SelectionFile extends Context.Service<
  SelectionFile,
  {
    /** The file's text, or `undefined` when there is no file yet. */
    readonly read: Effect.Effect<string | undefined, SelectionFileFailed>;
    /** Replaces the file in one step. */
    write(contents: string): Effect.Effect<void, SelectionFileFailed>;
  }
>()("@zeke/desktop/SelectionFile") {}

export class SelectionFileFailed extends Schema.TaggedError<
  SelectionFileFailed,
  { readonly brand: unique symbol }
>()("SelectionFileFailed", { operation: Schema.Literals(["read", "write"]) }) {}

/** Legacy version 1 file: a single `{ accountId, workspaceId }` pair. */
const SelectionFileV1 = Schema.Struct({
  version: Schema.Literal(1),
  selected: Schema.NullOr(Schema.Struct({ accountId: AccountId, workspaceId: WorkspaceId })),
});

/** Version 2 file: the active account and the last selected workspace per account. */
const SelectionFileV2 = Schema.Struct({
  version: Schema.Literal(2),
  activeAccountId: Schema.NullOr(AccountId),
  workspaceByAccount: Schema.Record(AccountId, WorkspaceId),
});

const SelectionFileContents = Schema.fromJsonString(
  Schema.Union([SelectionFileV1, SelectionFileV2]),
);

const decodeContents = Schema.decodeUnknownOption(SelectionFileContents);

/**
 * The remembered choice. Reads both v2 and legacy v1 files. A missing,
 * unreadable or unknown file means nothing is remembered; it never fails
 * the app.
 */
export const readSelection = (file: SelectionFile["Service"]): Effect.Effect<RememberedSelection> =>
  Effect.gen(function* () {
    const text = yield* file.read.pipe(
      Effect.catch(() =>
        Effect.logWarning("Reading the remembered workspace failed.").pipe(Effect.as(undefined)),
      ),
    );
    if (text === undefined) {
      return emptyRememberedSelection;
    }
    const contents = decodeContents(text);
    if (Option.isNone(contents)) {
      yield* Effect.logWarning("The remembered workspace file was unreadable; it is ignored.");
      return emptyRememberedSelection;
    }
    if (contents.value.version === 1) {
      const { selected } = contents.value;
      return selected === null
        ? emptyRememberedSelection
        : {
            activeAccountId: selected.accountId,
            workspaceByAccount: { [selected.accountId]: selected.workspaceId },
          };
    }
    return {
      activeAccountId: contents.value.activeAccountId,
      workspaceByAccount: contents.value.workspaceByAccount,
    };
  });

/** Writes the remembered choice. A failure is logged: the choice still holds for this run. */
export const writeSelection = (file: SelectionFile["Service"], remembered: RememberedSelection) =>
  file
    .write(
      JSON.stringify({
        version: 2,
        activeAccountId: remembered.activeAccountId,
        workspaceByAccount: remembered.workspaceByAccount,
      }),
    )
    .pipe(Effect.catch(() => Effect.logWarning("Remembering the workspace failed.")));

const isMissingFile = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/**
 * Reads and writes the text file at `filePath`, in the app's user-data
 * folder, for `SelectionFile` and the channels' `ChannelSelectionFile`.
 */
export const nodeTextFile = (filePath: string): SelectionFile["Service"] => ({
  read: Effect.tryPromise({
    try: async () => {
      try {
        return await readFile(filePath, "utf8");
      } catch (error) {
        if (isMissingFile(error)) {
          return undefined;
        }
        throw error;
      }
    },
    catch: () => new SelectionFileFailed({ operation: "read" }),
  }),
  write: (contents) =>
    Effect.tryPromise({
      try: () => writePrivateFile(filePath, contents),
      catch: () => new SelectionFileFailed({ operation: "write" }),
    }),
});

/** The selection file at `filePath`, in the app's user-data folder. */
export const nodeSelectionFile = (filePath: string) =>
  Layer.succeed(SelectionFile, SelectionFile.of(nodeTextFile(filePath)));

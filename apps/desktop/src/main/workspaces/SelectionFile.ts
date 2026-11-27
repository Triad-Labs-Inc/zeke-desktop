import { AccountId, WorkspaceId, type WorkspaceSelection } from "@zeke/shared";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { readFile } from "node:fs/promises";
import { writePrivateFile } from "../privateFile.ts";

/**
 * The small file that remembers which workspace the person chose, so the
 * app opens on it next time. It holds an account id and a workspace id,
 * nothing secret, so it is plain JSON. It is written whole, in one step
 * (`writePrivateFile`).
 *
 * `SelectionFile` reads and writes the text; tests use an in-memory one.
 */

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

/** The file as written: version 1. */
const SelectionFileContents = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    selected: Schema.NullOr(Schema.Struct({ accountId: AccountId, workspaceId: WorkspaceId })),
  }),
);

const decodeContents = Schema.decodeUnknownOption(SelectionFileContents);

/**
 * The remembered choice. A missing, unreadable or unknown file means
 * nothing is remembered; it never fails the app.
 */
export const readSelection = (file: SelectionFile["Service"]) =>
  Effect.gen(function* () {
    const text = yield* file.read.pipe(
      Effect.catch(() =>
        Effect.logWarning("Reading the remembered workspace failed.").pipe(Effect.as(undefined)),
      ),
    );
    if (text === undefined) {
      return null;
    }
    const contents = decodeContents(text);
    if (Option.isNone(contents)) {
      yield* Effect.logWarning("The remembered workspace file was unreadable; it is ignored.");
      return null;
    }
    return contents.value.selected;
  });

/** Writes the choice. A failure is logged: the choice still holds for this run. */
export const writeSelection = (file: SelectionFile["Service"], selected: WorkspaceSelection) =>
  file
    .write(JSON.stringify({ version: 1, selected }))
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

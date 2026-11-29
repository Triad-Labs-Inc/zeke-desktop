import { Context, Effect, Option, Schema } from "effect";
import type { SelectionFile } from "../workspaces/SelectionFile.ts";

/**
 * `updates.json`: whether this computer downloads a version it finds at
 * once ("Download updates automatically"), on by default. It belongs to the
 * computer, like the theme's `appearance.json`, so it sits at the root of
 * the user-data folder. It holds one boolean, nothing secret.
 */

/** The file that remembers the setting; tests use an in-memory one. */
export class UpdatesFile extends Context.Service<UpdatesFile, SelectionFile["Service"]>()(
  "@zeke/desktop/UpdatesFile",
) {}

/** The file as written: version 1. */
const UpdatesFileContents = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), automaticDownloads: Schema.Boolean }),
);

const decodeContents = Schema.decodeUnknownOption(UpdatesFileContents);

/**
 * The remembered setting. A missing, unreadable or unknown file means on;
 * it never fails the app.
 */
export const readAutomaticDownloads = (file: UpdatesFile["Service"]) =>
  Effect.gen(function* () {
    const text = yield* file.read.pipe(
      Effect.catch(() =>
        Effect.logWarning("Reading the remembered update setting failed.").pipe(
          Effect.as(undefined),
        ),
      ),
    );
    if (text === undefined) {
      return true;
    }
    const contents = decodeContents(text);
    if (Option.isNone(contents)) {
      yield* Effect.logWarning("The remembered update setting was unreadable; it is ignored.");
      return true;
    }
    return contents.value.automaticDownloads;
  });

/** Writes the setting. A failure is logged: the setting still holds for this run. */
export const writeAutomaticDownloads = (file: UpdatesFile["Service"], on: boolean) =>
  file
    .write(JSON.stringify({ version: 1, automaticDownloads: on }))
    .pipe(Effect.catch(() => Effect.logWarning("Remembering the update setting failed.")));

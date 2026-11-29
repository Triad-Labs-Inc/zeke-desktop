import { isReleaseVersion } from "@zeke/shared/desktopDownloads";
import { Context, Effect, Layer, Option, Ref, Schema, Semaphore } from "effect";
import type { SelectionFile } from "../workspaces/SelectionFile.ts";

/**
 * `updates.json`: what this computer remembers about updating. It belongs
 * to the computer, like the theme's `appearance.json`, so it sits at the
 * root of the user-data folder. It holds nothing secret:
 *
 * - `automaticDownloads`: whether a version found is downloaded at once
 *   ("Download updates automatically"), on by default (`Updates.ts`);
 * - `lastWelcomedVersion`, optional: the newest version whose "Updated
 *   to" card the person has seen or was spared (`ReleaseNotes.ts`). Files
 *   written before it existed have no such field and read as before.
 *
 * Both are written together, whole, by `UpdatesSettings`, one change at a
 * time, so a change of one never loses the other.
 *
 * A file that is there but cannot be read or decoded (a disk error, no
 * permission, a newer app's layout) is never overwritten with the
 * defaults on Zeke's own initiative: the version welcomed is not written
 * for the rest of the run. Only the person turning automatic downloads
 * on or off writes it, since they asked.
 */

/** The file that remembers the settings; tests use an in-memory one. */
export class UpdatesFile extends Context.Service<UpdatesFile, SelectionFile["Service"]>()(
  "@zeke/desktop/UpdatesFile",
) {}

/** The file as written: version 1. */
const UpdatesFileContents = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    automaticDownloads: Schema.Boolean,
    lastWelcomedVersion: Schema.optionalKey(Schema.String),
  }),
);

const decodeContents = Schema.decodeUnknownOption(UpdatesFileContents);

/** What `updates.json` remembers. */
export interface UpdatesSettingsContents {
  readonly automaticDownloads: boolean;
  /** A release version, or `undefined` when none is remembered. */
  readonly lastWelcomedVersion: string | undefined;
}

/** What the file held when this run started. */
export interface UpdatesSettingsAtStart extends UpdatesSettingsContents {
  /** Whether a file was there, readable or not: an earlier run wrote it. */
  readonly fileExisted: boolean;
  /**
   * Whether the file was there but could not be read or decoded: the
   * values above are then the defaults, not what it holds.
   */
  readonly unreadable: boolean;
}

/**
 * Reads the file once. A missing, unreadable or unknown file means the
 * defaults (automatic downloads on, no version welcomed); it never fails
 * the app. A `lastWelcomedVersion` that is not a release version is
 * ignored.
 */
const readAtStart = (file: UpdatesFile["Service"]) =>
  Effect.gen(function* () {
    const text = yield* file.read.pipe(
      Effect.map((read) => ({ read, failed: false })),
      Effect.catch(() =>
        Effect.logWarning("Reading the remembered update setting failed.").pipe(
          Effect.as({ read: undefined, failed: true }),
        ),
      ),
    );
    const defaults: UpdatesSettingsAtStart = {
      automaticDownloads: true,
      lastWelcomedVersion: undefined,
      fileExisted: text.failed || text.read !== undefined,
      unreadable: text.failed,
    };
    if (text.read === undefined) {
      return defaults;
    }
    const contents = decodeContents(text.read);
    if (Option.isNone(contents)) {
      yield* Effect.logWarning("The remembered update setting was unreadable; it is ignored.");
      return { ...defaults, unreadable: true };
    }
    const { automaticDownloads, lastWelcomedVersion } = contents.value;
    return {
      ...defaults,
      automaticDownloads,
      lastWelcomedVersion:
        lastWelcomedVersion !== undefined && isReleaseVersion(lastWelcomedVersion)
          ? lastWelcomedVersion
          : undefined,
    };
  });

/** The file's text for `contents`; without a version welcomed, the field is left out. */
const textOf = ({ automaticDownloads, lastWelcomedVersion }: UpdatesSettingsContents) =>
  JSON.stringify(
    lastWelcomedVersion === undefined
      ? { version: 1, automaticDownloads }
      : { version: 1, automaticDownloads, lastWelcomedVersion },
  );

const makeUpdatesSettings = Effect.gen(function* () {
  const file = yield* UpdatesFile;
  const atStart = yield* readAtStart(file);
  const current = yield* Ref.make<UpdatesSettingsContents>({
    automaticDownloads: atStart.automaticDownloads,
    lastWelcomedVersion: atStart.lastWelcomedVersion,
  });
  // One change at a time, so the file always ends with the last one.
  const writeLock = yield* Semaphore.make(1);

  /** Changes the settings and writes them. A failure is logged: the change still holds for this run. */
  const change = (update: (contents: UpdatesSettingsContents) => UpdatesSettingsContents) =>
    Effect.gen(function* () {
      const next = yield* Ref.updateAndGet(current, update);
      yield* file
        .write(textOf(next))
        .pipe(Effect.catch(() => Effect.logWarning("Remembering the update setting failed.")));
    }).pipe(Semaphore.withPermit(writeLock));

  return UpdatesSettings.of({
    atStart,
    setAutomaticDownloads: (on) => change((contents) => ({ ...contents, automaticDownloads: on })),
    // Never over a file this run could not read (see the top of this file).
    setLastWelcomedVersion: (version) =>
      atStart.unreadable
        ? Effect.void
        : change((contents) => ({ ...contents, lastWelcomedVersion: version })),
  });
});

/** The settings in `updates.json`, read once at start and written whole at each change. */
export class UpdatesSettings extends Context.Service<
  UpdatesSettings,
  {
    /** What the file held when this run started. */
    readonly atStart: UpdatesSettingsAtStart;
    /** Turns automatic downloads on or off, and remembers it. */
    setAutomaticDownloads(on: boolean): Effect.Effect<void>;
    /**
     * Remembers `version` as the newest version welcomed; does nothing
     * when the file was there but could not be read.
     */
    setLastWelcomedVersion(version: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/UpdatesSettings") {
  static readonly layer = Layer.effect(UpdatesSettings, makeUpdatesSettings);
}

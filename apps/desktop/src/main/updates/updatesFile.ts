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
 * - `announcedVersion`, optional: the newest version whose "Updated to"
 *   card the person has seen or was spared (`ReleaseNotes.ts`). Files
 *   written before it existed have no such field and read as before.
 *
 * Both are written together, whole, by `UpdatesSettings`, one change at a
 * time, so a change of one never loses the other.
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
    announcedVersion: Schema.optionalKey(Schema.String),
  }),
);

const decodeContents = Schema.decodeUnknownOption(UpdatesFileContents);

/** What `updates.json` remembers. */
export interface UpdatesSettingsContents {
  readonly automaticDownloads: boolean;
  /** A release version, or `undefined` when none is remembered. */
  readonly announcedVersion: string | undefined;
}

/** What the file held when this run started. */
export interface UpdatesSettingsAtStart extends UpdatesSettingsContents {
  /**
   * Whether a file was there: one Zeke could not read or did not
   * understand counts, since an earlier run wrote something.
   */
  readonly fileExisted: boolean;
}

/**
 * Reads the file once. A missing, unreadable or unknown file means the
 * defaults (automatic downloads on, no version announced); it never fails
 * the app. An `announcedVersion` that is not a release version is ignored.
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
      announcedVersion: undefined,
      fileExisted: text.failed || text.read !== undefined,
    };
    if (text.read === undefined) {
      return defaults;
    }
    const contents = decodeContents(text.read);
    if (Option.isNone(contents)) {
      yield* Effect.logWarning("The remembered update setting was unreadable; it is ignored.");
      return defaults;
    }
    const { automaticDownloads, announcedVersion } = contents.value;
    return {
      ...defaults,
      automaticDownloads,
      announcedVersion:
        announcedVersion !== undefined && isReleaseVersion(announcedVersion)
          ? announcedVersion
          : undefined,
    };
  });

/** The file's text for `contents`; without a version announced, the field is left out. */
const textOf = ({ automaticDownloads, announcedVersion }: UpdatesSettingsContents) =>
  JSON.stringify(
    announcedVersion === undefined
      ? { version: 1, automaticDownloads }
      : { version: 1, automaticDownloads, announcedVersion },
  );

const makeUpdatesSettings = Effect.gen(function* () {
  const file = yield* UpdatesFile;
  const atStart = yield* readAtStart(file);
  const current = yield* Ref.make<UpdatesSettingsContents>({
    automaticDownloads: atStart.automaticDownloads,
    announcedVersion: atStart.announcedVersion,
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
    setAnnouncedVersion: (version) =>
      change((contents) => ({ ...contents, announcedVersion: version })),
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
    /** Remembers `version` as the newest version announced. */
    setAnnouncedVersion(version: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/UpdatesSettings") {
  static readonly layer = Layer.effect(UpdatesSettings, makeUpdatesSettings);
}

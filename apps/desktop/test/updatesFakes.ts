import type { UpdatesView } from "@zeke/shared";
import type { MacChip } from "@zeke/shared/desktopDownloads";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { isDeepStrictEqual } from "node:util";
import plist from "plist";
import { appId } from "../src/main/appIdentity.ts";
import { SelectionFileFailed } from "../src/main/workspaces/SelectionFile.ts";
import {
  type ArchiveDigest,
  type DownloadedArchive,
  type DownloadProgress,
  Updater,
  UpdaterFailed,
} from "../src/main/updates/updater.ts";
import type { Announcement, ArchiveContents, Withdrawal } from "../src/main/updates/updateRules.ts";
import {
  checkInterval,
  firstCheckDelay,
  type ThisBuild,
  Updates,
  UpdatesListener,
} from "../src/main/updates/Updates.ts";
import { UpdatesFile, UpdatesSettings } from "../src/main/updates/updatesFile.ts";

/** The version the fake app runs. */
export const runningVersion = "0.1.0";

/** The build the fake app is: Apple silicon. */
export const testBuild: ThisBuild = { platform: "mac", chip: "arm64" };

/** The view of a run that has done nothing yet; tests spread their changes over it. */
export const startView: UpdatesView = {
  _tag: "UpdatesView",
  status: "idle",
  runningVersion,
  platform: "mac",
  chip: "arm64",
  newVersion: null,
  notice: null,
  problem: null,
  lastCheckedAt: null,
  download: null,
  automaticDownloads: true,
};

/** What a view says about where updating is, without the clock, the bytes or the setting. */
export const summaryOf = ({ status, newVersion, notice, problem }: UpdatesView) => ({
  status,
  newVersion,
  notice,
  problem,
});

/** The first bytes of the real main executables of the built app, per chip (`unzip -p … | xxd`). */
export const machOHeaders = {
  arm64: Uint8Array.of(0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00),
  x64: Uint8Array.of(0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01, 0x03, 0x00, 0x00, 0x80),
} satisfies Record<MacChip, Uint8Array>;

/** The size the feed announces for the arm64 archive of each version. */
export const archiveSize = 116_681_288;

/** What a genuine feed announces for `version`. */
export const releaseOf = (version: string): Announcement => ({
  version,
  files: [
    { url: `Zeke-${version}-arm64-mac.zip`, sha512: `arm64-${version}`, size: archiveSize },
    { url: `Zeke-${version}-x64-mac.zip`, sha512: `x64-${version}`, size: 124_027_174 },
  ],
});

/** What a genuine feed announces for 0.2.0. */
export const newerRelease = releaseOf("0.2.0");

/** The arm64 archive of `version`, as electron-updater downloads it. */
export const downloadOf = (version: string): DownloadedArchive => ({
  file: `/caches/zeke-updater/pending/Zeke-${version}-arm64-mac.zip`,
  size: archiveSize,
});

/** What reading the arm64 archive of `version` through measures, as the feed announces it. */
export const digestOf = (version: string): ArchiveDigest => ({
  sha512: `arm64-${version}`,
  size: archiveSize,
});

/** The path the fake download answers. */
export const downloadedFile = downloadOf("0.2.0").file;

/** An archive holding the app at `version`, with `extraEntries` beside its files. */
export const archiveOf = (
  version: string,
  extraEntries: ReadonlyArray<string> = [],
  executable: Uint8Array = machOHeaders.arm64,
): ArchiveContents => ({
  entries: [
    { name: "Zeke.app/", size: 0 },
    { name: "Zeke.app/Contents/", size: 0 },
    { name: "Zeke.app/Contents/Info.plist", size: 1_604 },
    { name: "Zeke.app/Contents/MacOS/Zeke", size: 68_784 },
    ...extraEntries.map((name) => ({ name, size: 0 })),
  ],
  infoPlist: plist.build({
    CFBundleIdentifier: appId,
    CFBundleShortVersionString: version,
    CFBundleExecutable: "Zeke",
  }),
  executable,
});

/** What the fake answers, which a test may change, and what it recorded. */
export interface FakeUpdater {
  /** The chips this run can start. */
  startableChips: ReadonlyArray<MacChip>;
  check: Effect.Effect<Announcement | undefined, UpdaterFailed>;
  /** What the server says about the announced version's withdrawal marker. */
  withdrawal: Effect.Effect<Withdrawal>;
  download: Effect.Effect<DownloadedArchive, UpdaterFailed>;
  archive: Effect.Effect<ArchiveContents, UpdaterFailed>;
  /** What reading the archive through measures, just before the hand-over. */
  digest: Effect.Effect<ArchiveDigest, UpdaterFailed>;
  /** Whether deleting an archive works; a locked file stays. */
  discardDeletes: boolean;
  /**
   * The archive downloaded earlier in this run, and what it was downloaded
   * for, while its file still exists: electron-updater hands it back for
   * the same announcement without downloading again
   * (`DownloadedUpdateHelper.validateDownloadedPath` checks only that the
   * file is still there).
   */
  kept: { readonly announcement: Announcement; readonly archive: DownloadedArchive } | undefined;
  /** Whether telling the window about a change dies, as a frame going away can. */
  listenerDies: boolean;
  /** Squirrel.Mac taking the update: by default the app quits, so it never returns. */
  install: Effect.Effect<never, UpdaterFailed>;
  /** The text of `updates.json`, or `undefined` for no file. */
  settingsFile: string | undefined;
  /** Whether reading `updates.json` fails, as an unreadable file does. */
  settingsFileReadFails: boolean;
  /** What was written to `updates.json`, in order. */
  settingsWrites: Array<string>;
  /** Tells `Updates` how far the latest download has come, as electron-updater would. */
  reportProgress: (progress: DownloadProgress) => Effect.Effect<void>;
  checks: number;
  /** The versions whose withdrawal marker was asked about, in order. */
  withdrawalsAsked: Array<string>;
  downloads: number;
  archivesRead: Array<string>;
  archivesMeasured: Array<string>;
  discarded: Array<string>;
  installs: number;
  views: Array<UpdatesView>;
}

/**
 * A stand-in for electron-updater, the window and `updates.json`. Each
 * call answers with the effect set in `fake`, and counts itself; the views
 * sent and the file's writes are recorded.
 */
export const makeFakeUpdater = () => {
  const fake: FakeUpdater = {
    startableChips: ["arm64"],
    check: Effect.succeed(newerRelease),
    withdrawal: Effect.succeed("not-withdrawn"),
    download: Effect.succeed(downloadOf("0.2.0")),
    archive: Effect.succeed(archiveOf(newerRelease.version)),
    digest: Effect.succeed(digestOf(newerRelease.version)),
    discardDeletes: true,
    kept: undefined,
    listenerDies: false,
    install: Effect.never,
    settingsFile: undefined,
    settingsFileReadFails: false,
    settingsWrites: [],
    reportProgress: () => Effect.void,
    checks: 0,
    withdrawalsAsked: [],
    downloads: 0,
    archivesRead: [],
    archivesMeasured: [],
    discarded: [],
    installs: 0,
    views: [],
  };

  const layer = Layer.mergeAll(
    Layer.succeed(
      Updater,
      Updater.of({
        runningVersion,
        get startableChips() {
          return fake.startableChips;
        },
        check: Effect.suspend(() => {
          fake.checks += 1;
          return fake.check;
        }),
        withdrawal: (version) =>
          Effect.suspend(() => {
            fake.withdrawalsAsked.push(version);
            return fake.withdrawal;
          }),
        download: (announcement, onProgress) =>
          Effect.suspend(() => {
            fake.reportProgress = onProgress;
            const { kept } = fake;
            if (kept !== undefined && isDeepStrictEqual(kept.announcement, announcement)) {
              return Effect.succeed(kept.archive);
            }
            fake.downloads += 1;
            return fake.download.pipe(
              Effect.tap((archive) =>
                Effect.sync(() => {
                  fake.kept = { announcement, archive };
                }),
              ),
            );
          }),
        readArchive: (file) =>
          Effect.suspend(() => {
            fake.archivesRead.push(file);
            return fake.archive;
          }),
        measureArchive: (file) =>
          Effect.suspend(() => {
            fake.archivesMeasured.push(file);
            return fake.digest;
          }),
        discard: (file) =>
          Effect.sync(() => {
            fake.discarded.push(file);
            if (fake.discardDeletes && fake.kept?.archive.file === file) {
              fake.kept = undefined;
            }
            return fake.discardDeletes;
          }),
        install: Effect.suspend(() => {
          fake.installs += 1;
          return fake.install;
        }),
      }),
    ),
    Layer.succeed(
      UpdatesListener,
      UpdatesListener.of({
        changed: (view) =>
          fake.listenerDies
            ? Effect.die("Render frame was disposed")
            : Effect.sync(() => void fake.views.push(view)),
      }),
    ),
    Layer.succeed(
      UpdatesFile,
      UpdatesFile.of({
        read: Effect.suspend(() =>
          fake.settingsFileReadFails
            ? Effect.fail(new SelectionFileFailed({ operation: "read" }))
            : Effect.succeed(fake.settingsFile),
        ),
        write: (contents) =>
          Effect.sync(() => {
            fake.settingsWrites.push(contents);
            fake.settingsFile = contents;
          }),
      }),
    ),
  );

  return {
    fake,
    layer: Updates.layer(testBuild).pipe(
      Layer.provide(UpdatesSettings.layer),
      Layer.provide(layer),
    ),
  };
};

/** A failure of any updater step. */
export const updaterFailed = Effect.fail(new UpdaterFailed());

/** Lets the forked fibers run until they wait on the clock or on each other. */
export const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) {
    yield* Effect.yieldNow;
  }
});

/** Runs `use` with the working updates over a fake updater that `setUp` prepares. */
export const run = <A>(
  use: (updates: Updates["Service"], fake: FakeUpdater) => Effect.Effect<A>,
  setUp: (fake: FakeUpdater) => void = () => {},
) => {
  const { fake, layer } = makeFakeUpdater();
  setUp(fake);
  return Effect.gen(function* () {
    return yield* use(yield* Updates, fake);
  }).pipe(Effect.provide(layer));
};

/** Moves the clock past the first check, and lets it run. */
export const passFirstCheck = TestClock.adjust(firstCheckDelay).pipe(Effect.andThen(settle));

/** Moves the clock to the next periodic check, and lets it run. */
export const passInterval = TestClock.adjust(checkInterval).pipe(Effect.andThen(settle));

/** The text of `updates.json` with automatic downloads off. */
export const automaticDownloadsOff = JSON.stringify({ version: 1, automaticDownloads: false });

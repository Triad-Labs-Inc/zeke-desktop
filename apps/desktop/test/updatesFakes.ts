import type { UpdatesView } from "@zeke/shared";
import { Effect, Layer } from "effect";
import plist from "plist";
import { appId } from "../src/main/appIdentity.ts";
import {
  type ArchiveContents,
  type CheckAnswer,
  Updater,
  UpdaterFailed,
  UpdatePrompt,
  Updates,
  UpdatesListener,
} from "../src/main/updates/Updates.ts";
import type { Announcement } from "../src/main/updates/updateRules.ts";

/** The version the fake app runs. */
export const runningVersion = "0.1.0";

/** What a genuine feed announces for 0.2.0. */
export const newerRelease: Announcement = {
  version: "0.2.0",
  fileUrls: ["Zeke-0.2.0-arm64-mac.zip", "Zeke-0.2.0-x64-mac.zip"],
};

/** The path the fake download answers. */
export const downloadedFile = "/caches/zeke-updater/pending/Zeke-0.2.0-arm64-mac.zip";

/** An archive holding the app at `version`, with `extraEntries` beside its files. */
export const archiveOf = (
  version: string,
  extraEntries: ReadonlyArray<string> = [],
): ArchiveContents => ({
  entries: [
    "Zeke.app/",
    "Zeke.app/Contents/",
    "Zeke.app/Contents/Info.plist",
    "Zeke.app/Contents/MacOS/Zeke",
    ...extraEntries,
  ],
  infoPlist: plist.build({ CFBundleIdentifier: appId, CFBundleShortVersionString: version }),
});

/** What the fake answers, which a test may change, and what it recorded. */
export interface FakeUpdater {
  check: Effect.Effect<Announcement | undefined, UpdaterFailed>;
  download: Effect.Effect<string, UpdaterFailed>;
  archive: Effect.Effect<ArchiveContents, UpdaterFailed>;
  /** Squirrel.Mac taking the update: by default the app quits, so it never returns. */
  install: Effect.Effect<never, UpdaterFailed>;
  /** Whether the person chooses Restart to update in the menu's message box. */
  restartFromPrompt: boolean;
  checks: number;
  downloads: number;
  archivesRead: Array<string>;
  discarded: Array<string>;
  installs: number;
  views: Array<UpdatesView>;
  answers: Array<CheckAnswer>;
}

/**
 * A stand-in for electron-updater, the window and the menu's message box.
 * Each call answers with the effect set in `fake`, and counts itself; the
 * views sent and the answers shown are recorded.
 */
export const makeFakeUpdater = () => {
  const fake: FakeUpdater = {
    check: Effect.succeed(newerRelease),
    download: Effect.succeed(downloadedFile),
    archive: Effect.succeed(archiveOf(newerRelease.version)),
    install: Effect.never,
    restartFromPrompt: false,
    checks: 0,
    downloads: 0,
    archivesRead: [],
    discarded: [],
    installs: 0,
    views: [],
    answers: [],
  };

  const layer = Layer.mergeAll(
    Layer.succeed(
      Updater,
      Updater.of({
        runningVersion,
        check: Effect.suspend(() => {
          fake.checks += 1;
          return fake.check;
        }),
        download: Effect.suspend(() => {
          fake.downloads += 1;
          return fake.download;
        }),
        readArchive: (file) =>
          Effect.suspend(() => {
            fake.archivesRead.push(file);
            return fake.archive;
          }),
        discard: (file) => Effect.sync(() => void fake.discarded.push(file)),
        install: Effect.suspend(() => {
          fake.installs += 1;
          return fake.install;
        }),
      }),
    ),
    Layer.succeed(
      UpdatesListener,
      UpdatesListener.of({ changed: (view) => Effect.sync(() => void fake.views.push(view)) }),
    ),
    Layer.succeed(
      UpdatePrompt,
      UpdatePrompt.of({
        answerCheck: (answer) =>
          Effect.sync(() => {
            fake.answers.push(answer);
            return fake.restartFromPrompt;
          }),
      }),
    ),
  );

  return { fake, layer: Updates.layer.pipe(Layer.provide(layer)) };
};

/** A failure of any updater step. */
export const updaterFailed = Effect.fail(new UpdaterFailed());

/** Lets the forked fibers run until they wait on the clock or on each other. */
export const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) {
    yield* Effect.yieldNow;
  }
});

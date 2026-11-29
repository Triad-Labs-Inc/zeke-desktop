import { assert, describe, it } from "@effect/vitest";
import type { PublishedRelease, ReleaseNotesView, UpdatesView } from "@zeke/shared";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { IpcChannel } from "../src/ipc.ts";
import {
  bundledReleasesUpTo,
  releasesFromNotesFiles,
} from "../src/main/updates/bundledReleaseNotes.ts";
import { PublishedNotesFailed } from "../src/main/updates/publishedNotes.ts";
import {
  isJustUpdated,
  publishedNotesTimeout,
  ReleaseNotes,
  ReleaseNotesListener,
  releasesToShow,
} from "../src/main/updates/ReleaseNotes.ts";
import { makeReleaseNotesIpcHandlers } from "../src/main/updates/releaseNotesIpc.ts";
import { UpdatesFile, UpdatesSettings } from "../src/main/updates/updatesFile.ts";
import { settle, startView } from "./updatesFakes.ts";

const releaseOf = (version: string, date: string | null = null): PublishedRelease => ({
  version,
  date,
  headline: `Zeke ${version}`,
  changes: [`A change in ${version}`],
  fixed: [],
});

/** The notes bundled with a build running 0.1.0. */
const bundled = [releaseOf("0.1.0")];

/** What the published file says once 0.2.0 is out. */
const publishedText = JSON.stringify({
  version: 1,
  releases: [
    { ...releaseOf("0.3.0", "2026-12-20"), headline: "Not live yet" },
    releaseOf("0.2.0", "2026-12-10"),
    { ...releaseOf("0.1.0", "2026-11-29"), headline: "Changed in the bucket" },
  ],
});

interface Fake {
  settingsFile: string | undefined;
  settingsWrites: Array<string>;
  views: Array<ReleaseNotesView>;
  fetches: number;
  fetch: Effect.Effect<string, PublishedNotesFailed>;
}

const run = <A>(
  use: (releaseNotes: ReleaseNotes["Service"], fake: Fake) => Effect.Effect<A>,
  options: { setUp?: (fake: Fake) => void; earlierRun?: boolean; updatesItself?: boolean } = {},
) => {
  const fake: Fake = {
    settingsFile: undefined,
    settingsWrites: [],
    views: [],
    fetches: 0,
    fetch: Effect.succeed(publishedText),
  };
  options.setUp?.(fake);
  const layer = ReleaseNotes.layer({
    runningVersion: "0.1.0",
    bundled,
    earlierRun: options.earlierRun ?? false,
    fetchPublished:
      options.updatesItself === false
        ? undefined
        : Effect.suspend(() => {
            fake.fetches += 1;
            return fake.fetch;
          }),
  }).pipe(
    Layer.provideMerge(UpdatesSettings.layer),
    Layer.provide([
      Layer.succeed(
        UpdatesFile,
        UpdatesFile.of({
          read: Effect.sync(() => fake.settingsFile),
          write: (contents) =>
            Effect.sync(() => {
              fake.settingsWrites.push(contents);
              fake.settingsFile = contents;
            }),
        }),
      ),
      Layer.succeed(
        ReleaseNotesListener,
        ReleaseNotesListener.of({
          changed: (view) => Effect.sync(() => void fake.views.push(view)),
        }),
      ),
    ]),
  );
  return Effect.gen(function* () {
    return yield* use(yield* ReleaseNotes, fake);
  }).pipe(Effect.provide(layer));
};

const updatesView = (changes: Partial<UpdatesView>): UpdatesView => ({ ...startView, ...changes });

const versionsOf = (view: ReleaseNotesView) => view.releases.map(({ version }) => version);

const settingsWith = (announcedVersion: string) =>
  JSON.stringify({ version: 1, automaticDownloads: false, announcedVersion });

describe("releasesToShow", () => {
  it("shows bundled text with the published day, and nothing above the newest version", () => {
    const shown = releasesToShow(
      bundled,
      [
        releaseOf("0.3.0"),
        releaseOf("0.2.0", "2026-12-10"),
        { ...releaseOf("0.1.0", "2026-11-29"), headline: "x" },
      ],
      "0.2.0",
    );
    assert.deepStrictEqual(shown, [
      releaseOf("0.2.0", "2026-12-10"),
      releaseOf("0.1.0", "2026-11-29"),
    ]);
    assert.deepStrictEqual(releasesToShow(bundled, undefined, "0.1.0"), bundled);
  });
});

describe("isJustUpdated", () => {
  it("is an update when the running version is newer than the one remembered", () => {
    assert.isTrue(isJustUpdated("0.1.0", "0.0.9", false, bundled));
    assert.isFalse(isJustUpdated("0.1.0", "0.1.0", true, bundled));
    assert.isFalse(isJustUpdated("0.1.0", "0.2.0", true, bundled));
  });

  it("with none remembered, is an update only after an earlier run, and only with notes", () => {
    assert.isTrue(isJustUpdated("0.1.0", undefined, true, bundled));
    assert.isFalse(isJustUpdated("0.1.0", undefined, false, bundled));
    assert.isFalse(isJustUpdated("0.1.0", "0.0.9", true, []));
  });
});

describe("the bundled release notes", () => {
  it("are the repository's notes up to the running version, newest first", () => {
    assert.deepStrictEqual(
      bundledReleasesUpTo("0.1.1").map(({ version, date }) => [version, date]),
      [
        ["0.1.1", null],
        ["0.1.0", null],
      ],
    );
    assert.strictEqual(
      bundledReleasesUpTo("0.1.2")[0]?.headline,
      "A cleaner window and a new message box.",
    );
  });

  it("leave out a file with another name, or one that does not read", () => {
    const releases = releasesFromNotesFiles(
      {
        "../release-notes/0.1.0.md": "First.\n\n- One\n",
        "../release-notes/notes.md": "First.\n\n- One\n",
        "../release-notes/0.0.9.md": "# Not notes\n",
        "../release-notes/0.2.0.md": "Later.\n\n- Two\n",
      },
      "0.1.0",
    );
    assert.deepStrictEqual(releases, [
      { version: "0.1.0", date: null, headline: "First.", changes: ["One"], fixed: [] },
    ]);
  });
});

describe("ReleaseNotes", () => {
  it.effect("shows the bundled notes, and fetches nothing until a version is found", () =>
    run((releaseNotes, fake) =>
      Effect.gen(function* () {
        const view = yield* releaseNotes.view;
        assert.deepStrictEqual(view.releases, bundled);
        assert.strictEqual(view.published, "not-needed");
        assert.isNull(view.announcedVersion);
        assert.strictEqual(fake.fetches, 0);
      }),
    ),
  );

  it.effect("fetches once a version is found, and shows its notes up to it, not above", () =>
    run((releaseNotes, fake) =>
      Effect.gen(function* () {
        yield* releaseNotes.followUpdates(updatesView({ status: "checking" }));
        assert.strictEqual(fake.fetches, 0);
        yield* releaseNotes.followUpdates(
          updatesView({ status: "downloading", newVersion: "0.2.0" }),
        );
        assert.strictEqual((yield* releaseNotes.view).published, "loading");
        yield* settle;
        const view = yield* releaseNotes.view;
        assert.strictEqual(view.published, "loaded");
        assert.deepStrictEqual(versionsOf(view), ["0.2.0", "0.1.0"]);
        // The bundled text wins; the day comes from the published notes.
        assert.deepStrictEqual(view.releases[1], releaseOf("0.1.0", "2026-11-29"));
        assert.isNull(view.readyVersion);
        assert.strictEqual(fake.views.at(-1)?.published, "loaded");

        // Progress and a ready update do not fetch again.
        yield* releaseNotes.followUpdates(
          updatesView({ status: "downloading", newVersion: "0.2.0" }),
        );
        yield* releaseNotes.followUpdates(updatesView({ status: "ready", newVersion: "0.2.0" }));
        yield* settle;
        assert.strictEqual(fake.fetches, 1);
        assert.strictEqual((yield* releaseNotes.view).readyVersion, "0.2.0");

        // Without a version announced, only the running version's notes show.
        yield* releaseNotes.followUpdates(updatesView({ status: "idle" }));
        assert.deepStrictEqual(versionsOf(yield* releaseNotes.view), ["0.1.0"]);
      }),
    ),
  );

  it.effect("says it failed, keeps the bundled notes, and tries again only when asked", () =>
    run(
      (releaseNotes, fake) =>
        Effect.gen(function* () {
          yield* releaseNotes.followUpdates(
            updatesView({ status: "available", newVersion: "0.2.0" }),
          );
          yield* settle;
          assert.strictEqual((yield* releaseNotes.view).published, "failed");
          assert.deepStrictEqual(versionsOf(yield* releaseNotes.view), ["0.1.0"]);
          yield* releaseNotes.followUpdates(
            updatesView({ status: "available", newVersion: "0.2.0" }),
          );
          yield* settle;
          assert.strictEqual(fake.fetches, 1);

          fake.fetch = Effect.succeed(publishedText);
          yield* releaseNotes.refresh;
          yield* settle;
          assert.strictEqual(fake.fetches, 2);
          assert.deepStrictEqual(versionsOf(yield* releaseNotes.view), ["0.2.0", "0.1.0"]);
        }),
      {
        setUp: (fake) => {
          fake.fetch = Effect.fail(new PublishedNotesFailed());
        },
      },
    ),
  );

  it.effect("refuses published notes that do not decode, and keeps the last good ones", () =>
    run((releaseNotes, fake) =>
      Effect.gen(function* () {
        yield* releaseNotes.followUpdates(updatesView({ status: "ready", newVersion: "0.2.0" }));
        yield* settle;
        fake.fetch = Effect.succeed(JSON.stringify({ version: 1, releases: [{ version: "<b>" }] }));
        yield* releaseNotes.refresh;
        yield* settle;
        const view = yield* releaseNotes.view;
        assert.strictEqual(view.published, "failed");
        assert.deepStrictEqual(versionsOf(view), ["0.2.0", "0.1.0"]);
      }),
    ),
  );

  it.effect("gives up on a fetch that takes too long", () =>
    run(
      (releaseNotes) =>
        Effect.gen(function* () {
          yield* releaseNotes.refresh;
          yield* settle;
          assert.strictEqual((yield* releaseNotes.view).published, "loading");
          yield* TestClock.adjust(publishedNotesTimeout);
          yield* settle;
          assert.strictEqual((yield* releaseNotes.view).published, "failed");
        }),
      {
        setUp: (fake) => {
          fake.fetch = Effect.never;
        },
      },
    ),
  );

  it.effect("never fetches in a copy that does not update itself", () =>
    run(
      (releaseNotes, fake) =>
        Effect.gen(function* () {
          yield* releaseNotes.followUpdates(
            updatesView({ status: "available", newVersion: "0.2.0" }),
          );
          yield* releaseNotes.refresh;
          yield* settle;
          assert.strictEqual(fake.fetches, 0);
          assert.strictEqual((yield* releaseNotes.view).published, "not-needed");
        }),
      { updatesItself: false },
    ),
  );
});

describe("Updated to", () => {
  it.effect("on a first install, shows nothing and remembers the running version", () =>
    run((releaseNotes, fake) =>
      Effect.gen(function* () {
        assert.isFalse((yield* releaseNotes.view).justUpdated);
        assert.deepStrictEqual(fake.settingsWrites, [
          JSON.stringify({ version: 1, automaticDownloads: true, announcedVersion: "0.1.0" }),
        ]);
      }),
    ),
  );

  it.effect("after an update from a version that remembered nothing, shows until dismissed", () =>
    run(
      (releaseNotes, fake) =>
        Effect.gen(function* () {
          assert.isTrue((yield* releaseNotes.view).justUpdated);
          assert.deepStrictEqual(fake.settingsWrites, []);
          yield* releaseNotes.dismissUpdatedNotice;
          assert.isFalse((yield* releaseNotes.view).justUpdated);
          assert.isFalse(fake.views.at(-1)?.justUpdated);
          assert.deepStrictEqual(fake.settingsWrites, [
            JSON.stringify({ version: 1, automaticDownloads: true, announcedVersion: "0.1.0" }),
          ]);
          // Once is enough.
          yield* releaseNotes.dismissUpdatedNotice;
          assert.strictEqual(fake.settingsWrites.length, 1);
        }),
      { earlierRun: true },
    ),
  );

  it.effect("after an update from a version it remembers, keeping the other setting", () =>
    run(
      (releaseNotes, fake) =>
        Effect.gen(function* () {
          assert.isTrue((yield* releaseNotes.view).justUpdated);
          yield* releaseNotes.dismissUpdatedNotice;
          assert.deepStrictEqual(fake.settingsWrites, [settingsWith("0.1.0")]);
        }),
      {
        setUp: (fake) => {
          fake.settingsFile = settingsWith("0.0.9");
        },
      },
    ),
  );

  it.effect("counts an updates.json without the version as an earlier run", () =>
    run(
      (releaseNotes) => Effect.map(releaseNotes.view, (view) => assert.isTrue(view.justUpdated)),
      {
        setUp: (fake) => {
          fake.settingsFile = JSON.stringify({ version: 1, automaticDownloads: true });
        },
      },
    ),
  );

  it.effect("does not show again once the running version is remembered", () =>
    run(
      (releaseNotes, fake) =>
        Effect.gen(function* () {
          assert.isFalse((yield* releaseNotes.view).justUpdated);
          assert.deepStrictEqual(fake.settingsWrites, []);
        }),
      {
        earlierRun: true,
        setUp: (fake) => {
          fake.settingsFile = settingsWith("0.1.0");
        },
      },
    ),
  );
});

describe("Release notes IPC handlers", () => {
  it.effect("answer the view, refresh and dismiss, ignoring what the window passes", () =>
    run(
      (releaseNotes, fake) =>
        Effect.gen(function* () {
          const handlers = yield* makeReleaseNotesIpcHandlers.pipe(
            Effect.provideService(ReleaseNotes, releaseNotes),
          );
          const first = yield* handlers[IpcChannel.getReleaseNotes]("https://evil.example");
          assert.strictEqual(first.runningVersion, "0.1.0");
          assert.isTrue(first.justUpdated);
          const loading = yield* handlers[IpcChannel.refreshReleaseNotes]({ url: "x" });
          assert.strictEqual(loading.published, "loading");
          yield* settle;
          assert.strictEqual(fake.fetches, 1);
          const dismissed = yield* handlers[IpcChannel.dismissUpdatedNotice]("0.0.1");
          assert.isFalse(dismissed.justUpdated);
          assert.include(fake.settingsFile ?? "", '"announcedVersion":"0.1.0"');
        }),
      { earlierRun: true },
    ),
  );
});

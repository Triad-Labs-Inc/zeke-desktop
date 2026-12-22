import type { TelemetryView } from "@zeke/shared";
import type {
  AnalyticsEnvironment,
  AnalyticsEventMap,
  AnalyticsEventName,
  AnalyticsPlatform,
} from "@zeke/shared/analyticsEvents";
import { sanitizeProperties } from "@zeke/shared/analyticsSanitize";
import { Context, Duration, Effect, FiberSet, Layer, Option, Ref, Schema, Semaphore } from "effect";
import { randomUUID } from "node:crypto";
import type { SelectionFile } from "../workspaces/SelectionFile.ts";
import { exceptionList } from "./exceptionList.ts";

/**
 * Anonymous usage and crash diagnostics from the main process, sent to
 * PostHog through the server's `/ingest` proxy (`telemetryBuild.ts` says
 * where). The window sends its own (`renderer/lib/analytics.ts`); this
 * service keeps the one switch both follow.
 *
 * - A build without a PostHog project token has no telemetry: the view
 *   says `available: false`, nothing is read, written or sent, and
 *   Settings shows no switch.
 * - Otherwise it is on until the person turns it off in Settings ›
 *   General. `telemetry.json`, at the root of the user-data folder beside
 *   `appearance.json` (it belongs to the computer), remembers the choice
 *   and this installation's random id. A file that is there but cannot be
 *   read or decoded might hold an "off", so diagnostics stay off for the
 *   run; it is never overwritten on Zeke's own initiative, as
 *   `mac-options.json` (`MacOptions.ts`): only the person changing the
 *   switch writes it.
 * - Main-process events are about the app, not a person: they go under
 *   the installation's random id with `$process_person_profile: false`,
 *   so they never join anyone's profile, and switching accounts cannot mix
 *   two people's data. The window identifies the signed-in person itself.
 * - Every property goes through `sanitizeProperties`, and every error
 *   through `exceptionList` (scrubbed messages and stack frames). Sends
 *   run in the background with a short timeout, never fail and never
 *   block their caller; a quit waits for them at most `flush`'s bound.
 *
 * Without Electron, so tests provide their own file, listener and
 * transport.
 */

/** The file that remembers the switch; tests use an in-memory one. */
export class TelemetryFile extends Context.Service<TelemetryFile, SelectionFile["Service"]>()(
  "@zeke/desktop/TelemetryFile",
) {}

/** Hears about every change, to pass it on to the window. */
export class TelemetryListener extends Context.Service<
  TelemetryListener,
  { changed(view: TelemetryView): Effect.Effect<void> }
>()("@zeke/desktop/TelemetryListener") {}

/**
 * Posts one JSON body to PostHog's capture endpoint. Never fails: a
 * refused or unreachable send is logged with a fixed sentence and dropped.
 */
export class TelemetryTransport extends Context.Service<
  TelemetryTransport,
  { send(url: string, body: string): Effect.Effect<void> }
>()("@zeke/desktop/TelemetryTransport") {}

/** What this run is, decided once at start-up. */
export interface TelemetrySetup {
  /** The build's PostHog project token, or `""` in a build without telemetry. */
  readonly token: string;
  /** Where to send (`<server>/ingest`), or `undefined` when nothing can be sent. */
  readonly ingestUrl: string | undefined;
  readonly appVersion: string;
  readonly platform: AnalyticsPlatform;
  readonly environment: AnalyticsEnvironment;
  readonly osVersion: string;
  readonly arch: string;
}

/** PostHog's capture path, as `apps/server/src/analytics/postHogAnalytics.ts` sends to. */
const capturePath = "/i/v0/e/";

/** How long a quit waits for sends still in flight. */
export const quitFlushTimeout = Duration.millis(1_500);

/** The file as written: version 1. */
const TelemetryFileContents = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    enabled: Schema.Boolean,
    installId: Schema.String.check(Schema.isUUID()),
  }),
);

const decodeContents = Schema.decodeUnknownOption(TelemetryFileContents);

const fileText = (enabled: boolean, installId: string) =>
  JSON.stringify({ version: 1, enabled, installId });

/** Diagnostics are on until the person turns them off. */
const enabledByDefault = true;

/** Shown in Settings › General when the choice took effect for this run but could not be written. */
export const telemetrySaveFailedNotice = (on: boolean) =>
  on
    ? "Diagnostics are on for this run, but Zeke could not save that choice. Try again."
    : "Diagnostics are off for this run, but Zeke could not save that choice. Try again.";

interface Remembered {
  readonly enabled: boolean;
  readonly installId: string;
}

/**
 * The remembered switch and id. No file yet: on by default, written there
 * now, so the id stays the same from run to run. A file that cannot be
 * read or decoded may hold the person's "off": off for this run, with an
 * id of its own, and the file is left as it is.
 */
const readRemembered = (file: TelemetryFile["Service"]) =>
  Effect.gen(function* () {
    const text = yield* file.read.pipe(
      Effect.asSome,
      Effect.catch(() =>
        Effect.logWarning("Reading the diagnostics setting failed.").pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(text)) {
      return { enabled: false, installId: randomUUID() } satisfies Remembered;
    }
    if (text.value === undefined) {
      const fresh: Remembered = { enabled: enabledByDefault, installId: randomUUID() };
      yield* file
        .write(fileText(fresh.enabled, fresh.installId))
        .pipe(Effect.catch(() => Effect.logWarning("Remembering the diagnostics setting failed.")));
      return fresh;
    }
    const contents = decodeContents(text.value);
    if (Option.isNone(contents)) {
      yield* Effect.logWarning(
        "The diagnostics setting file was unreadable; diagnostics stay off for this run.",
      );
      return { enabled: false, installId: randomUUID() } satisfies Remembered;
    }
    return { enabled: contents.value.enabled, installId: contents.value.installId };
  });

/** Where an error was caught, so error tracking can tell them apart. */
export type TelemetryExceptionSource =
  | "main"
  | "main-startup"
  | "main-unhandled-rejection"
  | "renderer-process-gone"
  | "child-process-gone";

const makeTelemetry = (setup: TelemetrySetup) =>
  Effect.gen(function* () {
    const file = yield* TelemetryFile;
    const listener = yield* TelemetryListener;
    const transport = yield* TelemetryTransport;

    const available = setup.token !== "" && setup.ingestUrl !== undefined;
    const remembered: Remembered = available
      ? yield* readRemembered(file)
      : { enabled: false, installId: "" };
    const enabled = yield* Ref.make(remembered.enabled);
    const saveFailed = yield* Ref.make(false);
    // One change at a time, so the file always ends with the last one.
    const changeLock = yield* Semaphore.make(1);
    // Sends in flight, which a quit waits for (`flush`).
    const sends = yield* FiberSet.make<void, never>();
    const url = available ? `${setup.ingestUrl}${capturePath}` : "";

    const view: Effect.Effect<TelemetryView> = Effect.gen(function* () {
      const current = available && (yield* Ref.get(enabled));
      const failed = available && (yield* Ref.get(saveFailed));
      return {
        _tag: "TelemetryView" as const,
        available,
        enabled: current,
        ingestUrl: available ? (setup.ingestUrl ?? null) : null,
        appVersion: setup.appVersion,
        notice: failed ? telemetrySaveFailedNotice(current) : null,
      };
    });

    // A listener that dies (a window whose frame is going away) changes nothing here.
    const tellWindow = view.pipe(
      Effect.flatMap((current) => listener.changed(current)),
      Effect.catchDefect(() => Effect.logWarning("Telling the window about diagnostics failed.")),
    );

    const superProperties = {
      platform: setup.platform,
      app_version: setup.appVersion,
      environment: setup.environment,
      os_version: setup.osVersion,
      arch: setup.arch,
    };

    /** Queues one event in the background; sends nothing when off or unavailable. */
    const send = (event: string, properties: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        if (!available || !(yield* Ref.get(enabled))) {
          return;
        }
        const body = JSON.stringify({
          api_key: setup.token,
          event,
          distinct_id: remembered.installId,
          timestamp: new Date().toISOString(),
          properties: {
            ...properties,
            ...superProperties,
            $lib: "zeke-desktop-main",
            // About the app, never a person: see the top of this file.
            $process_person_profile: false,
          },
        });
        yield* FiberSet.run(sends, transport.send(url, body));
      }).pipe(
        // Telemetry never fails nor breaks its caller.
        Effect.catchCause(() => Effect.logWarning("A diagnostics event could not be queued.")),
      );

    const capture = <Name extends AnalyticsEventName>(
      event: Name,
      properties: AnalyticsEventMap[Name],
    ) => Effect.suspend(() => send(event, sanitizeProperties(properties)));

    const captureException = (
      error: unknown,
      context: {
        readonly source: TelemetryExceptionSource;
        readonly handled?: boolean;
        readonly properties?: Readonly<Record<string, unknown>>;
      },
    ) =>
      Effect.suspend(() =>
        send("$exception", {
          ...sanitizeProperties(context.properties ?? {}),
          $exception_list: exceptionList(error, context.handled ?? false),
          $exception_level: context.handled === true ? "error" : "fatal",
          $exception_source: context.source,
        }),
      ).pipe(
        Effect.catchCause(() => Effect.logWarning("A diagnostics exception could not be built.")),
      );

    /**
     * Turns diagnostics on or off, remembers it, and tells the window,
     * which starts or stops its own. Turning them on says so once; turning
     * them off sends nothing more, not even that.
     */
    const setEnabled = (on: boolean) =>
      Effect.gen(function* () {
        if (!available) {
          yield* Effect.logWarning("This build has no diagnostics to turn on or off.");
          return;
        }
        const previous = yield* Ref.get(enabled);
        const retrying = yield* Ref.get(saveFailed);
        // The same choice again (a second click, a second window) changes and says
        // nothing, unless the previous write failed and the person is retrying it.
        if (previous === on && !retrying) {
          return;
        }
        yield* Ref.set(enabled, on);
        const saved = yield* file.write(fileText(on, remembered.installId)).pipe(
          Effect.as(true),
          Effect.catch(() =>
            Effect.logWarning("Remembering the diagnostics setting failed.").pipe(Effect.as(false)),
          ),
        );
        yield* Ref.set(saveFailed, !saved);
        yield* tellWindow;
        if (on && !previous) {
          yield* capture("telemetry_preference_changed", { enabled: true });
        }
      }).pipe(Semaphore.withPermit(changeLock));

    const flush = (timeout: Duration.Input) =>
      FiberSet.awaitEmpty(sends).pipe(Effect.timeoutOption(timeout), Effect.asVoid);

    return Telemetry.of({
      view,
      isEnabled: Effect.map(Ref.get(enabled), (on) => available && on),
      setEnabled,
      capture,
      captureException,
      flush,
    });
  });

export class Telemetry extends Context.Service<
  Telemetry,
  {
    readonly view: Effect.Effect<TelemetryView>;
    /** Whether anything is sent now: the build has telemetry and the switch is on. */
    readonly isEnabled: Effect.Effect<boolean>;
    setEnabled(on: boolean): Effect.Effect<void>;
    /** One product analytics event, sent in the background; never fails. */
    capture<Name extends AnalyticsEventName>(
      event: Name,
      properties: AnalyticsEventMap[Name],
    ): Effect.Effect<void>;
    /** One `$exception`, scrubbed, sent in the background; never fails. */
    captureException(
      error: unknown,
      context: {
        readonly source: TelemetryExceptionSource;
        readonly handled?: boolean;
        readonly properties?: Readonly<Record<string, unknown>>;
      },
    ): Effect.Effect<void>;
    /** Waits for the sends in flight, at most `timeout`. */
    flush(timeout: Duration.Input): Effect.Effect<void>;
  }
>()("@zeke/desktop/Telemetry") {
  static readonly layer = (setup: TelemetrySetup) => Layer.effect(Telemetry, makeTelemetry(setup));
}

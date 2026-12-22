import type { TelemetryView } from "@zeke/shared";
import {
  accountConsentOf,
  type AnalyticsConsent,
  consentAllows,
  withActiveAccount,
  withChoice,
  withoutAccount,
  withServerChoice,
} from "@zeke/shared/analyticsConsent";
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
 * Pseudonymous usage and crash diagnostics from the main process, sent to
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
 * - The switch and each account's own choice on the server decide together
 *   (`@zeke/shared/analyticsConsent`); `consentSync.ts` makes the calls. The
 *   file holds both, so an account's opt-out holds from the next start on,
 *   before the server is asked.
 * - Session replay is apart, and off until the person asks for it. The
 *   answer is for the account that gave it: it is taken back when another
 *   account, or none, is in use, and when diagnostics go off for the
 *   account, here or on another device. It never comes back by itself.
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
    // Left out by a file from before them: no replay, no account heard of.
    sessionReplayEnabled: Schema.optionalKey(Schema.Boolean),
    accountId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    accounts: Schema.optionalKey(
      Schema.Record(
        Schema.String,
        Schema.Struct({ enabled: Schema.Boolean, delivered: Schema.Boolean }),
      ),
    ),
  }),
);

const decodeContents = Schema.decodeUnknownOption(TelemetryFileContents);

const fileText = (installId: string, choices: Choices) =>
  JSON.stringify({
    version: 1,
    enabled: choices.consent.device,
    installId,
    sessionReplayEnabled: choices.sessionReplay,
    // The one in use, even while its choice is not known: the next run then
    // starts off for it, not with the permission of the account before it.
    accountId: choices.activeAccountId,
    accounts: choices.consent.accounts,
  });

/** Diagnostics are on until the person turns them off. */
const enabledByDefault = true;

/** Shown in Settings › General when the choice took effect for this run but could not be written. */
export const telemetrySaveFailedNotice = (on: boolean) =>
  on
    ? "Diagnostics are on for this run, but Zeke could not save that choice. Try again."
    : "Diagnostics are off for this run, but Zeke could not save that choice. Try again.";

/** The same for the session replay switch. */
export const sessionReplaySaveFailedNotice =
  "Your session replay choice holds for this run, but Zeke could not save it. Try again.";

interface Choices {
  readonly consent: AnalyticsConsent;
  /** The account in use, or `null` for nobody signed in: a choice made now is its own. */
  readonly activeAccountId: string | null;
  /**
   * The account the view speaks for. It is the one in use, except while
   * that one's choice is not known yet, when nothing is sent.
   */
  readonly spokenForAccountId: string | null;
  /** Asked for by the account in use. */
  readonly sessionReplay: boolean;
}

interface Remembered {
  readonly installId: string;
  readonly choices: Choices;
  /**
   * Whether these are the person's choices. `false` for a file that could
   * not be read: off here, but nothing to tell the server or to write.
   */
  readonly known: boolean;
}

const choicesOf = (device: boolean): Choices => ({
  consent: { device, accounts: {} },
  activeAccountId: null,
  spokenForAccountId: null,
  sessionReplay: false,
});

const unknownChoices = (): Remembered => ({
  installId: randomUUID(),
  choices: choicesOf(false),
  known: false,
});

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
      return unknownChoices();
    }
    if (text.value === undefined) {
      const fresh: Remembered = {
        installId: randomUUID(),
        choices: choicesOf(enabledByDefault),
        known: true,
      };
      yield* file
        .write(fileText(fresh.installId, fresh.choices))
        .pipe(Effect.catch(() => Effect.logWarning("Remembering the diagnostics setting failed.")));
      return fresh;
    }
    const contents = decodeContents(text.value);
    if (Option.isNone(contents)) {
      yield* Effect.logWarning(
        "The diagnostics setting file was unreadable; diagnostics stay off for this run.",
      );
      return unknownChoices();
    }
    const { enabled, installId, sessionReplayEnabled, accountId, accounts } = contents.value;
    return {
      installId,
      choices: {
        consent: { device: enabled, accounts: accounts ?? {} },
        activeAccountId: accountId ?? null,
        spokenForAccountId: accountId ?? null,
        sessionReplay: enabled && sessionReplayEnabled === true,
      },
      known: true,
    } satisfies Remembered;
  });

/**
 * Without the accounts signed out here, but for a choice the server
 * still has to hear, and the account spoken for until another is.
 */
const withoutSignedOut = (
  { consent, spokenForAccountId }: Choices,
  here: ReadonlySet<string> | undefined,
) =>
  here === undefined
    ? consent
    : Object.keys(consent.accounts)
        .filter((id) => !here.has(id) && id !== spokenForAccountId)
        .reduce(withoutAccount, consent);

const speakingFor = (current: Choices, accountId: string | null, isKnown: boolean) => ({
  ...current,
  spokenForAccountId: accountId,
  consent:
    accountId === null || !isKnown
      ? current.consent
      : withActiveAccount(current.consent, accountId),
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
      : { installId: "", choices: choicesOf(false), known: false };
    const choices = yield* Ref.make(remembered.choices);
    const known = yield* Ref.make(remembered.known);
    // What to tell the person while the last choice they made here is not saved.
    const saveFailedNotice = yield* Ref.make<string | null>(null);
    // The accounts signed in on this computer, once `consentSync.ts` said so.
    const signedInHere = yield* Ref.make<ReadonlySet<string> | undefined>(undefined);
    // One change at a time, so the file always ends with the last one.
    const changeLock = yield* Semaphore.make(1);
    // Sends in flight, which a quit waits for (`flush`).
    const sends = yield* FiberSet.make<void, never>();
    const url = available ? `${setup.ingestUrl}${capturePath}` : "";

    const isOn = Effect.map(
      Ref.get(choices),
      ({ consent, spokenForAccountId }) => available && consentAllows(consent, spokenForAccountId),
    );

    /** `isOn` may still be the last account's answer; a send needs that of the account in use. */
    const canSend = Effect.gen(function* () {
      const { activeAccountId, spokenForAccountId } = yield* Ref.get(choices);
      return activeAccountId === spokenForAccountId && (yield* isOn);
    });

    const view: Effect.Effect<TelemetryView> = Effect.gen(function* () {
      const current = yield* isOn;
      const { spokenForAccountId, sessionReplay } = yield* Ref.get(choices);
      return {
        _tag: "TelemetryView" as const,
        available,
        enabled: current,
        sessionReplayEnabled: current && sessionReplay,
        accountId: available ? spokenForAccountId : null,
        ingestUrl: available ? (setup.ingestUrl ?? null) : null,
        appVersion: setup.appVersion,
        notice: yield* Ref.get(saveFailedNotice),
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

    /** Queues one event in the background; sends nothing when off, unavailable or not known yet. */
    const send = (event: string, properties: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        if (!(yield* canSend)) {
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

    const followers: Array<Effect.Effect<void>> = [];

    /** Writes everything, so one that works saves whatever an earlier one could not. */
    const write = Effect.gen(function* () {
      const saved = yield* file.write(fileText(remembered.installId, yield* Ref.get(choices))).pipe(
        Effect.as(true),
        Effect.catch(() =>
          Effect.logWarning("Remembering the diagnostics setting failed.").pipe(Effect.as(false)),
        ),
      );
      if (saved) {
        yield* Ref.set(saveFailedNotice, null);
      }
      return saved;
    });

    /**
     * A choice the person made here, for the account in use: kept, shown,
     * and passed on to who follows them. `notice` says it could not be saved.
     */
    const choose = (notice: string, change: (current: Choices) => Choices) =>
      Effect.gen(function* () {
        yield* Ref.update(choices, (current) => ({
          ...change(current),
          spokenForAccountId: current.activeAccountId,
        }));
        yield* Ref.set(known, true);
        if (!(yield* write)) {
          yield* Ref.set(saveFailedNotice, notice);
        }
        yield* tellWindow;
        yield* Effect.forEach(followers, (follower) => follower, { discard: true });
      });

    /**
     * Turns diagnostics on or off for this computer and the account in
     * use, remembers it, and tells the window, which starts or stops its
     * own. Turning them on says so once; turning them off sends nothing
     * more, not even that.
     */
    const setEnabled = (on: boolean) =>
      Effect.gen(function* () {
        if (!available) {
          yield* Effect.logWarning("This build has no diagnostics to turn on or off.");
          return;
        }
        const { activeAccountId, spokenForAccountId } = yield* Ref.get(choices);
        // While the choice of the account in use is not known, any is a new one.
        const isSame = activeAccountId === spokenForAccountId && (yield* isOn) === on;
        // The same choice again (a second click, a second window) changes and says
        // nothing, unless the last one is still to be saved.
        if (isSame && (yield* Ref.get(saveFailedNotice)) === null) {
          return;
        }
        yield* choose(telemetrySaveFailedNotice(on), (current) => ({
          ...current,
          consent: isSame
            ? current.consent
            : withChoice(current.consent, on, current.activeAccountId),
          sessionReplay: on && current.sessionReplay,
        }));
        if (on && !isSame) {
          yield* capture("telemetry_preference_changed", { enabled: true });
        }
      }).pipe(Semaphore.withPermit(changeLock));

    const setSessionReplayEnabled = (on: boolean) =>
      Effect.gen(function* () {
        const { consent, activeAccountId, sessionReplay } = yield* Ref.get(choices);
        // Replay is part of diagnostics: with those off there is none to ask for.
        if (!available || !consentAllows(consent, activeAccountId)) {
          return;
        }
        if (sessionReplay === on && (yield* Ref.get(saveFailedNotice)) === null) {
          return;
        }
        yield* choose(sessionReplaySaveFailedNotice, (current) => ({
          ...current,
          sessionReplay: on,
        }));
      }).pipe(Semaphore.withPermit(changeLock));

    /** Makes no choice, so it cannot undo one that arrived from the server meanwhile. */
    const retrySave = Effect.gen(function* () {
      if ((yield* Ref.get(saveFailedNotice)) !== null && (yield* write)) {
        yield* tellWindow;
      }
    }).pipe(Semaphore.withPermit(changeLock));

    /**
     * What Zeke learned of an account: never a choice of the person's here,
     * so a failed write says nothing; the next one holds everything.
     */
    const learn = (change: (current: Choices, isKnown: boolean) => Choices) =>
      Effect.gen(function* () {
        const isKnown = yield* Ref.get(known);
        const before = yield* Ref.get(choices);
        const changed = change(before, isKnown);
        const here = yield* Ref.get(signedInHere);
        const after = {
          ...changed,
          consent: withoutSignedOut(changed, here),
          sessionReplay:
            changed.sessionReplay &&
            changed.activeAccountId === before.activeAccountId &&
            consentAllows(changed.consent, changed.activeAccountId),
        };
        if (JSON.stringify(after) === JSON.stringify(before)) {
          return;
        }
        yield* Ref.set(choices, after);
        if (isKnown) {
          yield* write;
        }
        yield* tellWindow;
      }).pipe(Semaphore.withPermit(changeLock));

    const accountActive = (accountId: string | null) =>
      learn((current, isKnown) => {
        const next = { ...current, activeAccountId: accountId };
        const isSettled =
          accountId === null ||
          !isKnown ||
          !current.consent.device ||
          accountConsentOf(current.consent, accountId) !== undefined;
        return isSettled ? speakingFor(next, accountId, isKnown) : next;
      });

    const accountSettled = (accountId: string) =>
      learn((current, isKnown) =>
        current.activeAccountId === accountId ? speakingFor(current, accountId, isKnown) : current,
      );

    const accountsSignedIn = (accountIds: ReadonlyArray<string>) =>
      Ref.set(signedInHere, new Set(accountIds)).pipe(Effect.andThen(learn((current) => current)));

    const heard = (accountId: string, enabled: boolean, saved?: boolean) =>
      learn((current) => ({
        ...current,
        consent: withServerChoice(current.consent, accountId, enabled, saved),
      }));

    const flush = (timeout: Duration.Input) =>
      FiberSet.awaitEmpty(sends).pipe(Effect.timeoutOption(timeout), Effect.asVoid);

    return Telemetry.of({
      view,
      isEnabled: canSend,
      setEnabled,
      setSessionReplayEnabled,
      retrySave,
      consent: Effect.gen(function* () {
        return available && (yield* Ref.get(known)) ? (yield* Ref.get(choices)).consent : undefined;
      }),
      accountActive,
      accountSettled,
      accountsSignedIn,
      heard,
      followChoices: (follower) => Effect.sync(() => void followers.push(follower)),
      capture,
      captureException,
      flush,
    });
  });

export class Telemetry extends Context.Service<
  Telemetry,
  {
    readonly view: Effect.Effect<TelemetryView>;
    /**
     * Whether anything is sent now: the build has telemetry, the switch is
     * on, and the choice of the account in use is known and is yes.
     */
    readonly isEnabled: Effect.Effect<boolean>;
    setEnabled(on: boolean): Effect.Effect<void>;
    /** Asks for session replay, or no longer; nothing while diagnostics are off. */
    setSessionReplayEnabled(on: boolean): Effect.Effect<void>;
    /** Saves the choices again, after a view whose `notice` says they were not. */
    readonly retrySave: Effect.Effect<void>;
    /**
     * For `consentSync.ts`: the switch and what is known of each account's
     * choice, or `undefined` when there is nothing to keep in step (a build
     * without telemetry, or a file that could not be read).
     */
    readonly consent: Effect.Effect<AnalyticsConsent | undefined>;
    /**
     * The account in use now, or `null`: the person's choices are its own
     * from here on, and its choice counts as soon as it is known.
     */
    accountActive(accountId: string | null): Effect.Effect<void>;
    /**
     * The server answered for the account, or could not: if it is still in
     * use, what is known of it counts now, and nothing known counts as off.
     */
    accountSettled(accountId: string): Effect.Effect<void>;
    /**
     * Every account signed in on this computer: what the server already has
     * of any other's choice is forgotten, since it may change there unheard.
     */
    accountsSignedIn(accountIds: ReadonlyArray<string>): Effect.Effect<void>;
    /** What the server holds for an account: read, or answered to a save of `saved`. */
    heard(accountId: string, enabled: boolean, saved?: boolean): Effect.Effect<void>;
    /** Runs `follower` after each choice the person makes here; it must not wait. */
    followChoices(follower: Effect.Effect<void>): Effect.Effect<void>;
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

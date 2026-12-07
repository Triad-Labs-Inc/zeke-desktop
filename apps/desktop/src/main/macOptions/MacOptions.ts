import type { MacOptionsView } from "@zeke/shared";
import { Context, Effect, Layer, Option, Ref, Schema, Semaphore } from "effect";
import type { SelectionFile } from "../workspaces/SelectionFile.ts";

/**
 * Settings › General's macOS rows: two options that belong to the computer, not
 * to an account, and apply only on macOS.
 *
 * - "Launch Zeke when you log in": macOS's own login item. macOS remembers
 *   it, and the person can change it in System Settings too, so no file
 *   of ours holds it: every view reads it again from the system. Only the
 *   installed app may change it; a development run would register the
 *   Electron binary itself, so it never sets it, and never reads it
 *   either (it would read Electron's).
 * - "Keep Zeke running when the window is closed": remembered in
 *   `mac-options.json` at the root of the user-data folder, beside
 *   `appearance.json`. On by default. `index.ts` asks it at each close
 *   of the window (`windowClosing.ts` holds the rules).
 *
 * A file that is there but cannot be read or decoded (a disk error, no
 * permission, a newer app's layout) means the default for the run and is
 * never overwritten on Zeke's own initiative, like `updates.json`
 * (`updatesFile.ts`): only the person changing the switch writes it.
 *
 * Off macOS nothing here applies: the file is neither read nor written,
 * and the login item is never touched.
 *
 * Without Electron, so tests provide their own login item, file and
 * listener.
 */

/** macOS's login item for this app; tests use a fake one. */
export class LoginItem extends Context.Service<
  LoginItem,
  {
    /** Whether macOS opens the app at login now. */
    readonly read: Effect.Effect<boolean>;
    /** Asks macOS to open the app at login, or not. macOS may refuse without saying so. */
    set(openAtLogin: boolean): Effect.Effect<void>;
  }
>()("@zeke/desktop/LoginItem") {}

/** The file that remembers "keep running"; tests use an in-memory one. */
export class MacOptionsFile extends Context.Service<MacOptionsFile, SelectionFile["Service"]>()(
  "@zeke/desktop/MacOptionsFile",
) {}

/** Hears about every change, to pass it on to the window. */
export class MacOptionsListener extends Context.Service<
  MacOptionsListener,
  { changed(view: MacOptionsView): Effect.Effect<void> }
>()("@zeke/desktop/MacOptionsListener") {}

/** Where this run is, which decides what applies. */
export interface MacOptionsSetup {
  /** Whether the app runs on macOS. */
  readonly onMac: boolean;
  /** Whether this is the installed app, the only one that may change the login item. */
  readonly installed: boolean;
}

/** The file as written: version 1. */
const MacOptionsFileContents = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), keepRunning: Schema.Boolean }),
);

const decodeContents = Schema.decodeUnknownOption(MacOptionsFileContents);

/** "Keep running" is on until the person turns it off. */
const keepRunningByDefault = true;

/** The notice when macOS answers with another value than the one asked for. */
export const loginItemRefusedNotice =
  "macOS did not change this. Check Login Items in System Settings › General.";

/**
 * The remembered "keep running". A missing, unreadable or unknown file
 * means the default; it never fails the app.
 */
const readKeepRunning = (file: MacOptionsFile["Service"]) =>
  Effect.gen(function* () {
    const text = yield* file.read.pipe(
      Effect.catch(() =>
        Effect.logWarning("Reading the remembered Mac options failed.").pipe(Effect.as(undefined)),
      ),
    );
    if (text === undefined) {
      return keepRunningByDefault;
    }
    const contents = decodeContents(text);
    if (Option.isNone(contents)) {
      yield* Effect.logWarning("The remembered Mac options file was unreadable; it is ignored.");
      return keepRunningByDefault;
    }
    return contents.value.keepRunning;
  });

const makeMacOptions = ({ onMac, installed }: MacOptionsSetup) =>
  Effect.gen(function* () {
    const loginItem = yield* LoginItem;
    const file = yield* MacOptionsFile;
    const listener = yield* MacOptionsListener;

    const canChangeOpenAtLogin = onMac && installed;
    const keepRunning = yield* Ref.make(
      onMac ? yield* readKeepRunning(file) : keepRunningByDefault,
    );
    // What the person last asked macOS for, while macOS has not agreed:
    // the notice shows only while the system's value differs from it, and
    // goes once they agree (say, after the person turned it on in System
    // Settings and came back). `undefined` when nothing is pending.
    const askedOpenAtLogin = yield* Ref.make<boolean | undefined>(undefined);
    // One change at a time, so the file always ends with the last one.
    const changeLock = yield* Semaphore.make(1);

    const view: Effect.Effect<MacOptionsView> = Effect.gen(function* () {
      const openAtLogin = canChangeOpenAtLogin ? yield* loginItem.read : false;
      const asked = yield* Ref.get(askedOpenAtLogin);
      const stillRefused = asked !== undefined && asked !== openAtLogin;
      if (!stillRefused) {
        yield* Ref.set(askedOpenAtLogin, undefined);
      }
      return {
        _tag: "MacOptionsView" as const,
        applies: onMac,
        openAtLogin,
        canChangeOpenAtLogin,
        keepRunning: yield* Ref.get(keepRunning),
        notice: stillRefused ? loginItemRefusedNotice : null,
      };
    });

    // A listener that dies (a window whose frame is going away) changes nothing here.
    const tellWindow = view.pipe(
      Effect.flatMap((current) => listener.changed(current)),
      Effect.catchDefect(() =>
        Effect.logWarning("Telling the window about the Mac options failed."),
      ),
    );

    /** Asks macOS, then the view reads back what it did: macOS can refuse without failing. */
    const setOpenAtLogin = (open: boolean) =>
      Effect.gen(function* () {
        if (!canChangeOpenAtLogin) {
          yield* Effect.logWarning("The login item can change only in the installed app on macOS.");
          return;
        }
        yield* loginItem.set(open);
        // The view reads macOS back and compares it with this.
        yield* Ref.set(askedOpenAtLogin, open);
        yield* tellWindow;
      }).pipe(Semaphore.withPermit(changeLock));

    /** A failed write is logged: the choice still holds for this run. */
    const setKeepRunning = (on: boolean) =>
      Effect.gen(function* () {
        if (!onMac) {
          yield* Effect.logWarning("Keeping Zeke running applies only on macOS.");
          return;
        }
        yield* Ref.set(keepRunning, on);
        yield* file
          .write(JSON.stringify({ version: 1, keepRunning: on }))
          .pipe(Effect.catch(() => Effect.logWarning("Remembering the Mac options failed.")));
        yield* tellWindow;
      }).pipe(Semaphore.withPermit(changeLock));

    return MacOptions.of({
      view,
      keepRunning: Ref.get(keepRunning),
      setOpenAtLogin,
      setKeepRunning,
    });
  });

export class MacOptions extends Context.Service<
  MacOptions,
  {
    /** The whole view, with the login item read from macOS again. */
    readonly view: Effect.Effect<MacOptionsView>;
    /** Whether "keep running" is on, so a close hides the window; `index.ts` asks at each close. */
    readonly keepRunning: Effect.Effect<boolean>;
    /** Asks macOS to open Zeke at login, or not, then tells the window what macOS did. */
    setOpenAtLogin(open: boolean): Effect.Effect<void>;
    /** Turns "keep running" on or off, remembers it, and tells the window. */
    setKeepRunning(on: boolean): Effect.Effect<void>;
  }
>()("@zeke/desktop/MacOptions") {
  static readonly layer = (setup: MacOptionsSetup) =>
    Layer.effect(MacOptions, makeMacOptions(setup));
}

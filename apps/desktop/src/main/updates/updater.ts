import type { MacChip } from "@zeke/shared/desktopDownloads";
import { Context, type Effect, Schema } from "effect";
import type { Announcement, ArchiveContents } from "./updateRules.ts";

/**
 * What `Updates.ts` asks of electron-updater and the archive tools. The
 * working implementation is in `electronServices.ts`; tests provide a fake.
 */

/** A step of updating failed. Nothing about why is kept: it is logged as a fixed sentence. */
export class UpdaterFailed extends Schema.TaggedError<
  UpdaterFailed,
  { readonly brand: unique symbol }
>()("UpdaterFailed", {}) {}

/** A downloaded archive: the very file Squirrel.Mac is handed at `install`, and its size. */
export interface DownloadedArchive {
  readonly file: string;
  readonly bytes: number;
}

/**
 * What a downloaded archive's bytes are, read through from its file: its
 * SHA-512 in base64, as the feed writes it, and its size.
 */
export interface ArchiveDigest {
  readonly sha512: string;
  readonly bytes: number;
}

/** electron-updater and the archive tools, behind the calls `Updates` makes. */
export class Updater extends Context.Service<
  Updater,
  {
    /** The version running now. */
    readonly runningVersion: string;
    /** The chips whose app this run can start (`startableChips`). */
    readonly startableChips: ReadonlyArray<MacChip>;
    /**
     * Asks the feed for the newest version: `undefined` when electron-updater
     * found none newer, or there is no feed. It fails only when the feed
     * could not be read. Interrupting it stops the request.
     */
    readonly check: Effect.Effect<Announcement | undefined, UpdaterFailed>;
    /**
     * Downloads the version `check` just found. Interrupting it stops the
     * transfer, deletes an archive that finished meanwhile, and returns once
     * electron-updater has let go of it.
     */
    readonly download: Effect.Effect<DownloadedArchive, UpdaterFailed>;
    /** Lists a downloaded archive and reads its app's `Info.plist` and main executable. */
    readArchive(file: string): Effect.Effect<ArchiveContents, UpdaterFailed>;
    /** Reads a downloaded archive through, a part at a time, and measures it. */
    measureArchive(file: string): Effect.Effect<ArchiveDigest, UpdaterFailed>;
    /** Deletes a downloaded archive that was refused or let go of. */
    discard(file: string): Effect.Effect<void>;
    /**
     * Hands the archive downloaded last to Squirrel.Mac and quits to install
     * it. It never succeeds: on success the app quits; it fails when
     * Squirrel.Mac refuses the update or cannot install it, however late.
     * Call it at most once per run (`Updates.ts` says why).
     */
    readonly install: Effect.Effect<never, UpdaterFailed>;
  }
>()("@zeke/desktop/Updater") {}

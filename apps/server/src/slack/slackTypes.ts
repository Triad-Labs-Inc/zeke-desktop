import type { PushWork } from "../push/pushJobs.ts";
import type { Database } from "@zeke/db";
import type { AppBuild } from "@zeke/shared";
import { Duration, type Effect, type Redacted } from "effect";
import type { TimeoutError } from "effect/Cause";
import type { FileStore } from "../FileStore.ts";
import type { LinkPreviews } from "../LinkPreviews.ts";
import type { PictureCache } from "../pictureCache.ts";
import type { Rooms } from "../Rooms.ts";
import type { PeopleReadSettings } from "./peopleRead.ts";
import type { ChannelsReadSettings } from "./slackChannelsRead.ts";
import type { SlackFileDownloadTiming } from "./slackFileDownloads.ts";
import type { SlackFileReaderSource } from "./slackFileReaders.ts";
import type { FileCopyTiming } from "./slackFiles.ts";
import type { HistorySettings } from "./slackHistory.ts";
import type { SlackWork } from "./slackWork.ts";

/**
 * Shared public types, database runner alias, and wiring options for the
 * Slack service (`Slack.ts`) and its sub-modules under `slack/`.
 */

export type RunDatabase = <A, E>(
  query: Effect.Effect<A, E, Database>,
) => Effect.Effect<A, E | TimeoutError>;

/**
 * How long a read of Slack's people or channels runs after a request (a
 * connect, a Refresh): within the 10 seconds `Rooms.inBackground` gives
 * work after a request. The hourly sweep goes on with what is left.
 */
export const backgroundReadBudget = Duration.seconds(8);

/**
 * What a server with the Slack app set up holds: the app's three secrets,
 * the active token key's 32 bytes (and optional full versioned keyring),
 * and whether it asks for the optional scopes of read marks
 * (`slackSetUp.ts` reads them).
 */
export interface SlackSetUp {
  readonly clientId: Redacted.Redacted;
  readonly clientSecret: Redacted.Redacted;
  readonly signingSecret: Redacted.Redacted;
  readonly tokenKeyBytes: Uint8Array;
  /** Active key version for new encryptions (defaults to `1` when omitted). */
  readonly tokenKeyVersion?: number;
  /** All configured token keys by version (defaults to `{ [tokenKeyVersion]: tokenKeyBytes }`). */
  readonly tokenKeys?: ReadonlyMap<number, Uint8Array>;
  readonly askReadMarks: boolean;
  /** `SLACK_BOT=on`: the bot's scopes are asked for and Zeke Sync can be approved. */
  readonly botOn: boolean;
}

/**
 * How Slack's return to the callback page ended, for the page to say:
 *
 * - `ready`: the connection is held; the page shows `finishCode` and the
 *   Zeke workspace's name, and opens the app of `desktopBuild` with the
 *   code and the attempt's id.
 * - `expired`: the state is unknown, spent or expired (or the attempt's
 *   person left meanwhile).
 * - `refused`: the person cancelled at Slack, or Slack refused the code.
 * - `unavailable`: Slack or the database could not be reached.
 * - `not-set-up`: this server has no Slack app.
 */
export type SlackCallbackOutcome =
  | {
      readonly kind: "ready";
      readonly finishCode: string;
      readonly attemptId: string;
      readonly desktopBuild: AppBuild;
      /** The Zeke workspace the code connects, so a person can tell it is not theirs. */
      readonly workspaceName: string;
      /** What the code connects: the workspace, or the reader's own Slack account in it. */
      readonly purpose: "workspace" | "own";
    }
  | { readonly kind: "expired" | "refused" | "unavailable" | "not-set-up" };

/**
 * A workspace whose room hears `SlackChanged`, and whether the change
 * touched what the channel list says of a channel's link (a link made or
 * turned off, a linked channel renamed or given a new id): only then do
 * the apps load their channels again.
 */
export interface SlackChange {
  readonly workspaceId: string;
  readonly linksChanged: boolean;
  /**
   * People whose channels changed with it (auto-sync put them in a new
   * channel): their routing notes are read again, for the workspace, as
   * after any channel write (`tellSlackChange`).
   */
  readonly notesFor?: ReadonlyArray<string>;
  /**
   * The private channels whose people changed with it (a channel
   * auto-sync made following Slack's members): everyone in them hears
   * their people list changed.
   */
  readonly peopleChangedIn?: ReadonlyArray<string>;
}

/**
 * Slack's `channel_created` (https://docs.slack.dev/reference/events/channel_created):
 * a public channel was created. Only Slack's answer to `conversations.info`
 * says what it is.
 */
export interface SlackChannelCreated {
  readonly kind: "created";
  readonly slackChannelId: string;
  /** Who the event says created it: their connected account asks first, and is in it. */
  readonly creatorSlackUserId?: string;
}

export interface SlackFromDatabaseOptions {
  readonly publicOrigin: string;
  readonly setUp: SlackSetUp | undefined;
  readonly fetch: typeof globalThis.fetch;
  /** The rooms: work after the request, and what to tell of changes. */
  readonly rooms: Rooms["Service"];
  /** Where stored events go: the live queue (`slack/slackWork.ts`). */
  readonly work: SlackWork;
  /**
   * Where live Slack messages and reactions leave their mobile push jobs
   * (`push/pushJobs.ts`); none when left out.
   */
  readonly push?: PushWork;
  readonly peopleRead?: PeopleReadSettings;
  /** The most rows one pass of the authors' rewrite changes (tests make it small). */
  readonly authorsPassRows?: number;
  /** Paces reads of Slack's channels (tests make it instant). */
  readonly channelsRead?: ChannelsReadSettings;
  /** How big a history copy's step is (tests make it small). */
  readonly history?: HistorySettings;
  /** How long a Slack file's copy may stall, and take in all (tests make them short). */
  readonly fileCopy?: FileCopyTiming;
  /** How long one ask of reads from Slack may call Slack (tests make it short). */
  readonly readsFromSlackBudgetMillis?: number;
  /** How long a download of a Slack file may take before it streams (tests make it short). */
  readonly fileDownload?: SlackFileDownloadTiming;
  /**
   * The readers of a Slack file to download, from Zeke's own sources
   * (`slackFileReaderSources`); tests put one of their own first.
   */
  readonly fileReaderSources?: (
    sources: ReadonlyArray<SlackFileReaderSource>,
  ) => ReadonlyArray<SlackFileReaderSource>;
  /**
   * Where message files' bytes live (`FileStore`), for the file copy and
   * for posting a message's files to Slack; without it neither runs.
   */
  readonly fileStore?: FileStore["Service"];
  /**
   * The cache in front of Google for the bot posts' icons
   * (`caches.default` in the Worker); none when left out.
   */
  readonly iconCache?: PictureCache;
  /**
   * Link previews, for a message written in Zeke and edited in Slack,
   * whose pages are read again (`LinkPreviews.none` in the tests that
   * are about something else).
   */
  readonly linkPreviews: LinkPreviews["Service"];
  /**
   * The workspaces the hourly sweep acts on (expired attempts, queued
   * tokens, people and channels to read); every one when left out.
   * Tests name their own, since test files share one Postgres.
   */
  readonly sweepOnly?: ReadonlyArray<string>;
}

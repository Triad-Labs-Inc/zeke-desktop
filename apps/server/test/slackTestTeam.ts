import { assert } from "@effect/vitest";
import {
  localServerOrigin,
  SlackConnectFinished,
  slackConnectFinishPath,
  SlackConnectStarted,
  slackOAuthCallbackPath,
  workspaceSlackConnectPath,
} from "@zeke/shared";
import type { SlackReadMarkKey } from "@zeke/db";
import { Context, Duration, Effect, Logger } from "effect";
import * as HttpEffect from "effect/http/HttpEffect";
import { AndroidAssetLinks } from "../src/androidAssetLinks.ts";
import { AppleAppSiteAssociation } from "../src/appleAppSiteAssociation.ts";
import { Auth } from "../src/Auth.ts";
import { Channels } from "../src/Channels.ts";
import { Conversations } from "../src/Conversations.ts";
import { DatabaseHealth } from "../src/DatabaseHealth.ts";
import { DocRooms } from "../src/DocRooms.ts";
import { DocMedia } from "../src/DocMedia.ts";
import { Docs } from "../src/Docs.ts";
import { Spaces } from "../src/Spaces.ts";
import { Downloads } from "../src/Downloads.ts";
import { FileStore } from "../src/FileStore.ts";
import { handleRequest } from "../src/handleRequest.ts";
import { Invites } from "../src/Invites.ts";
import { Members } from "../src/Members.ts";
import { MessageFiles } from "../src/MessageFiles.ts";
import { Messages } from "../src/Messages.ts";
import { Inbox } from "../src/Inbox.ts";
import { Search } from "../src/Search.ts";
import { NotificationSettings } from "../src/NotificationSettings.ts";
import { Push } from "../src/Push.ts";
import { Pins } from "../src/Pins.ts";
import { MessageDrafts } from "../src/MessageDrafts.ts";
import { SavedItems } from "../src/SavedItems.ts";
import { PushDevices } from "../src/PushDevices.ts";
import { RoutingNotes } from "../src/RoutingNotes.ts";
import { Rooms } from "../src/Rooms.ts";
import { Slack, type SlackSetUp } from "../src/Slack.ts";
import { CustomEmoji } from "../src/CustomEmoji.ts";
import type { DmPromotionStepResult } from "../src/slack/slackDmPromotion.ts";
import type { DmRemovalStepResult } from "../src/slack/slackDmRemoval.ts";
import type { SlackDmPromotionTarget, SlackDmRemovalTarget } from "../src/slack/slackDmRules.ts";
import type { EmojiImportStepResult } from "../src/slack/slackEmojiImport.ts";
import type { FileCopyTiming, FileStepResult } from "../src/slack/slackFiles.ts";
import type { SlackFileDownloadTiming } from "../src/slack/slackFileDownloads.ts";
import type { SlackFileReaderSource } from "../src/slack/slackFileReaders.ts";
import type { HistorySettings, HistoryStepResult } from "../src/slack/slackHistory.ts";
import type { PictureCache } from "../src/pictureCache.ts";
import { LinkPreviews } from "../src/LinkPreviews.ts";
import type { InboxResult } from "../src/slack/slackInbound.ts";
import type { OutboundResult } from "../src/slack/slackOutbound.ts";
import type { ReadMarkResult } from "../src/slack/slackReadMarks.ts";
import { slackReadMarkScopes, slackRequiredUserScopes } from "../src/slack/slackOAuth.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { type FakeSlack, fakeSlackApp, fakeSlackSetUp, makeFakeSlack } from "./fakeSlack.ts";
import { makeMemoryFileStore } from "./memoryFileStore.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bodyText, expectJson, jsonRequest, type Team, withTeam } from "./testRoutes.ts";

/**
 * The Slack routes' test harness, shared by `slack.test.ts` and
 * `slackPeople.test.ts`: a team with the local stand-in for Slack, the
 * server's whole request handler over it with the logs collected, and the
 * steps of a connection as the browser and the app take them.
 */

export const redirectUri = `${localServerOrigin}${slackOAuthCallbackPath}`;

export interface SlackTeam extends Team {
  readonly slack: FakeSlack;
  readonly logLines: Array<string>;
  readonly fetchSlack: (path: string, init?: RequestInit) => Effect.Effect<Response>;
  /** The server's Slack service, for the hourly sweep. */
  readonly slackService: Slack["Service"];
  /** The same server on the same database, with other Slack secrets (another token key). */
  readonly withSetUp: (setUp: SlackSetUp) => {
    readonly service: Slack["Service"];
    readonly fetchSlack: (path: string, init?: RequestInit) => Effect.Effect<Response>;
  };
  /** The inbox row ids sent to the live queue and not taken yet. */
  readonly queued: Array<string>;
  /** Hands every queued row id to the live queue's consumer, as one batch. */
  readonly takeQueued: () => Effect.Effect<ReadonlyArray<InboxResult>>;
  /** The jobs to Slack sent to the live queue and not taken yet. */
  readonly outbound: Array<string>;
  /**
   * Hands every queued job to Slack to the live queue's consumer, as one
   * batch, then the ones it asked back for (a reply waiting for its
   * parent) until none is left or `rounds` batches ran: answers each
   * batch's results.
   */
  readonly takeOutbound: (rounds?: number) => Effect.Effect<ReadonlyArray<OutboundResult>>;
  /** The read marks for Slack sent to the live queue and not taken yet. */
  readonly readMarks: Array<SlackReadMarkKey>;
  /**
   * Hands every queued read mark to the live queue's consumer, as one
   * batch, and keeps those it asked back for (without waiting their delay):
   * answers the batch's results.
   */
  readonly takeReadMarks: () => Effect.Effect<ReadonlyArray<ReadMarkResult>>;
  /** The workspaces whose rewrite of Slack authors was sent to the live queue and not run yet. */
  readonly queuedAuthors: Array<string>;
  /** Runs every queued pass of the authors' rewrite, and the passes they send; answers how many ran. */
  readonly takeAuthors: () => Effect.Effect<number>;
  /** The history copies whose next step was sent to the history queue and not taken yet. */
  readonly historyQueued: Array<string>;
  /**
   * Takes the history queue's steps one at a time, as its consumer does
   * (each step done sends the next), until none is queued or `limit`
   * steps ran: answers each step's result.
   */
  readonly takeHistory: (limit?: number) => Effect.Effect<ReadonlyArray<HistoryStepResult>>;
  /** The message files' store, in memory, which the file copy writes and posts read. */
  readonly files: ReturnType<typeof makeMemoryFileStore>;
  /** The messages whose file copy steps were sent to the history queue and not taken yet. */
  readonly filesQueued: Array<string>;
  /**
   * Takes the file copy's steps one at a time, as the history queue's
   * consumer does (a step that leaves more sends the message again), until
   * none is queued or `limit` steps ran: answers each step's result.
   */
  readonly takeFiles: (limit?: number) => Effect.Effect<ReadonlyArray<FileStepResult>>;
  /** The posts whose next upload to Slack was sent to the history queue and not taken yet. */
  readonly uploadsQueued: Array<string>;
  /**
   * Takes the uploads' steps one at a time, as the history queue's
   * consumer does (each step sends the next itself), until none is queued
   * or `limit` steps ran: answers each step's result.
   */
  readonly takeUploads: (limit?: number) => Effect.Effect<ReadonlyArray<FileStepResult>>;
  /** The imports of Slack's emoji whose next step was sent to the history queue and not taken yet. */
  readonly emojiQueued: Array<string>;
  /**
   * Takes the emoji import's steps one at a time, as the history queue's
   * consumer does (a step that leaves more sends the next), until none is
   * queued or `limit` steps ran: answers each step's result.
   */
  readonly takeEmojiImport: (limit?: number) => Effect.Effect<ReadonlyArray<EmojiImportStepResult>>;
  /** The DM copy removals sent to the history queue and not taken yet. */
  readonly dmRemovalsQueued: Array<SlackDmRemovalTarget>;
  /** Takes the DM copy removal steps until none is queued or `limit` steps ran. */
  readonly takeDmRemovals: (limit?: number) => Effect.Effect<ReadonlyArray<DmRemovalStepResult>>;
  /** The DM participant promotion continuations sent to the history queue and not taken yet. */
  readonly dmPromotionsQueued: Array<SlackDmPromotionTarget>;
  /** Takes the DM participant promotion steps until none is queued or `limit` steps ran. */
  readonly takeDmPromotions: (
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<DmPromotionStepResult>>;
}

/**
 * A team (Ada owner, Grace admin, Linus member, Mary guest, Eve outside)
 * with a Slack. Reads of Slack's people and channels run without pauses
 * between pages.
 */
export const withSlackTeam = <A, E>(
  use: (team: SlackTeam) => Effect.Effect<A, E>,
  /** `null` for a server without the Slack app's secrets. */
  setUp: SlackSetUp | null = fakeSlackSetUp,
  options: {
    readonly pageSize?: number;
    readonly authorsPassRows?: number;
    readonly history?: HistorySettings;
    readonly fileCopy?: FileCopyTiming;
    /** How long one ask of reads from Slack may call Slack. */
    readonly readsFromSlackBudgetMillis?: number;
    readonly fileDownload?: SlackFileDownloadTiming;
    readonly fileReaderSources?: (
      sources: ReadonlyArray<SlackFileReaderSource>,
    ) => ReadonlyArray<SlackFileReaderSource>;
    /** The cache in front of Google for the bot posts' icons. */
    readonly iconCache?: PictureCache;
    /**
     * The web link previews read pages from; with none, no page is read
     * (`LinkPreviews.none`). Every name resolves to a public address.
     */
    readonly pagesFetch?: typeof globalThis.fetch;
  } = {},
) =>
  withTeam((team) =>
    Effect.gen(function* () {
      const slack = makeFakeSlack();
      const queued: Array<string> = [];
      const outbound: Array<string> = [];
      const readMarks: Array<SlackReadMarkKey> = [];
      const queuedAuthors: Array<string> = [];
      const historyQueued: Array<string> = [];
      const filesQueued: Array<string> = [];
      const uploadsQueued: Array<string> = [];
      const emojiQueued: Array<string> = [];
      const dmRemovalsQueued: Array<SlackDmRemovalTarget> = [];
      const dmPromotionsQueued: Array<SlackDmPromotionTarget> = [];
      const files = makeMemoryFileStore();
      const logLines: Array<string> = [];
      const collectLogs = Logger.make((logOptions) => {
        logLines.push(JSON.stringify(Logger.formatStructured.log(logOptions)));
      });
      const linkPreviews =
        options.pagesFetch === undefined
          ? LinkPreviews.none
          : LinkPreviews.fromDatabase(team.database, {
              fetch: options.pagesFetch,
              resolve: () => Effect.succeed(["93.184.216.34"]),
              publicOrigin: localServerOrigin,
            });
      const serviceWith = (withSetUp: SlackSetUp | undefined) =>
        Slack.fromDatabase(team.database, {
          publicOrigin: localServerOrigin,
          setUp: withSetUp,
          fetch: slack.fetch,
          rooms: team.rooms,
          work: {
            enqueue: (rowIds) => Effect.sync(() => void queued.push(...rowIds)),
            enqueueAuthors: (workspaceIds) =>
              Effect.sync(() => void queuedAuthors.push(...workspaceIds)),
            enqueueOutbound: (jobIds) => Effect.sync(() => void outbound.push(...jobIds)),
            enqueueReadMarks: (keys) => Effect.sync(() => void readMarks.push(...keys)),
            enqueueHistory: (copyIds) => Effect.sync(() => void historyQueued.push(...copyIds)),
            enqueueSlackFiles: (messageIds) =>
              Effect.sync(() => void filesQueued.push(...messageIds)),
            enqueueSlackUploads: (jobIds) => Effect.sync(() => void uploadsQueued.push(...jobIds)),
            enqueueEmojiImport: (importIds) =>
              Effect.sync(() => void emojiQueued.push(...importIds)),
            enqueueDmRemoval: (keys) => Effect.sync(() => void dmRemovalsQueued.push(...keys)),
            enqueueDmPromotion: (targets) =>
              Effect.sync(() => void dmPromotionsQueued.push(...targets)),
          },
          push: team.pushWork.work,
          fileStore: files.store,
          ...(options.history === undefined ? {} : { history: options.history }),
          ...(options.fileCopy === undefined ? {} : { fileCopy: options.fileCopy }),
          ...(options.readsFromSlackBudgetMillis === undefined
            ? {}
            : { readsFromSlackBudgetMillis: options.readsFromSlackBudgetMillis }),
          ...(options.fileDownload === undefined ? {} : { fileDownload: options.fileDownload }),
          ...(options.fileReaderSources === undefined
            ? {}
            : { fileReaderSources: options.fileReaderSources }),
          ...(options.iconCache === undefined ? {} : { iconCache: options.iconCache }),
          linkPreviews,
          peopleRead: { pageGap: Duration.zero, pageSize: options.pageSize ?? 200 },
          ...(options.authorsPassRows === undefined
            ? {}
            : { authorsPassRows: options.authorsPassRows }),
          channelsRead: {
            listGap: Duration.zero,
            membersGap: Duration.zero,
            pageSize: options.pageSize ?? 200,
          },
          // Test files run side by side on one Postgres: a sweep here never
          // takes another test's read, with another stand-in for Slack.
          sweepOnly: [team.workspaceId],
        });
      const fetchWith = (service: Slack["Service"], withSetUp: SlackSetUp | undefined) => {
        const handler = HttpEffect.toWebHandler(
          handleRequest
            .pipe(
              Effect.provideService(Docs, Docs.unavailable),
              Effect.provideService(Spaces, Spaces.unavailable),
              Effect.provideService(DocMedia, DocMedia.unavailable),
              Effect.provideService(DocRooms, DocRooms.none),
            )
            .pipe(
              Effect.provideService(AppleAppSiteAssociation, AppleAppSiteAssociation.none),
              Effect.provideService(AndroidAssetLinks, AndroidAssetLinks.none),
            )
            .pipe(
              Effect.provideService(DatabaseHealth, DatabaseHealth.none),
              Effect.provideService(Auth, team.auth),
              Effect.provideService(
                Workspaces,
                Workspaces.fromDatabase(team.database, files.store),
              ),
              Effect.provideService(Members, team.members),
              Effect.provideService(
                Invites,
                Invites.fromDatabase(team.database, localServerOrigin, team.fakeEmail.email),
              ),
              Effect.provideService(
                Channels,
                Channels.fromDatabase(team.database, { slackBot: withSetUp?.botOn === true }),
              ),
              Effect.provideService(Conversations, Conversations.fromDatabase(team.database)),
              Effect.provideService(
                Messages,
                Messages.fromDatabase(team.database, { slackBot: withSetUp?.botOn === true }),
              ),
              Effect.provideService(MessageFiles, MessageFiles.fromDatabase(team.database)),
              Effect.provideService(FileStore, files.store),
              Effect.provideService(
                CustomEmoji,
                CustomEmoji.fromDatabase(team.database, files.store, {
                  sweepOnly: [team.workspaceId],
                }),
              ),
              // One provide for the account's services: a pipe takes at most 20 steps.
              Effect.provide(
                Context.make(NotificationSettings, NotificationSettings.unavailable).pipe(
                  Context.add(PushDevices, PushDevices.unavailable),
                  Context.add(Push, Push.none),
                  Context.add(Pins, Pins.unavailable),
                  Context.add(SavedItems, SavedItems.unavailable),
                  Context.add(MessageDrafts, MessageDrafts.unavailable),
                ),
              ),
              Effect.provideService(Inbox, Inbox.unavailable),
              Effect.provideService(Search, Search.unavailable),
              Effect.provideService(RoutingNotes, RoutingNotes.fromDatabase(team.database)),
              Effect.provideService(Rooms, team.rooms),
              Effect.provideService(Downloads, Downloads.none),
              Effect.provideService(Slack, service),
              Effect.provideService(LinkPreviews, linkPreviews),
              Effect.provide(Logger.layer([collectLogs])),
            ),
        );
        return (path: string, init?: RequestInit) =>
          Effect.promise(() => handler(new Request(new URL(path, localServerOrigin), init)));
      };
      const slackService = serviceWith(setUp ?? undefined);
      const fetchSlack = fetchWith(slackService, setUp ?? undefined);
      const withSetUp = (other: SlackSetUp) => {
        const service = serviceWith(other);
        return { service, fetchSlack: fetchWith(service, other) };
      };
      const takeQueued = () => slackService.takeEvents(queued.splice(0));
      // As the live queue does: a job answered with a delay comes back.
      const takeOutbound = (rounds = 1) =>
        Effect.gen(function* () {
          const results: Array<OutboundResult> = [];
          for (let round = 0; round < rounds && outbound.length > 0; round += 1) {
            const batch = yield* slackService.takeOutbound(outbound.splice(0));
            results.push(...batch);
            for (const result of batch) {
              if (result.retryInSeconds !== null) {
                outbound.push(result.jobId);
              }
            }
          }
          return results;
        });
      const takeReadMarks = () =>
        Effect.gen(function* () {
          const batch = yield* slackService.takeReadMarks(readMarks.splice(0));
          for (const result of batch) {
            if (result.retryInSeconds !== null) {
              readMarks.push(result.key);
            }
          }
          return batch;
        });
      // As the live queue does: each pass that leaves more sends the next.
      const takeAuthors = () =>
        Effect.gen(function* () {
          let passes = 0;
          while (queuedAuthors.length > 0) {
            const workspaceId = queuedAuthors.shift() ?? "";
            yield* slackService.rewriteAuthors(workspaceId);
            passes += 1;
          }
          return passes;
        });
      const takeHistory = (limit = 100) =>
        Effect.gen(function* () {
          const results: Array<HistoryStepResult> = [];
          while (results.length < limit) {
            const copyId = historyQueued.shift();
            if (copyId === undefined) {
              break;
            }
            const result = yield* slackService.takeHistoryStep(copyId);
            results.push(result);
            if (result.kind === "next") {
              historyQueued.push(copyId);
            }
          }
          return results;
        });
      const takeFiles = (limit = 100) =>
        Effect.gen(function* () {
          const results: Array<FileStepResult> = [];
          while (results.length < limit) {
            const messageId = filesQueued.shift();
            if (messageId === undefined) {
              break;
            }
            const result = yield* slackService.takeFileStep(messageId);
            results.push(result);
            if (result.kind === "next") {
              filesQueued.push(messageId);
            }
          }
          return results;
        });
      const takeEmojiImport = (limit = 100) =>
        Effect.gen(function* () {
          const results: Array<EmojiImportStepResult> = [];
          while (results.length < limit) {
            const importId = emojiQueued.shift();
            if (importId === undefined) {
              break;
            }
            const result = yield* slackService.takeEmojiImportStep(importId);
            results.push(result);
            if (result.kind === "next") {
              emojiQueued.push(importId);
            }
          }
          return results;
        });
      const takeDmRemovals = (limit = 100) =>
        Effect.gen(function* () {
          const results: Array<DmRemovalStepResult> = [];
          while (results.length < limit) {
            const key = dmRemovalsQueued.shift();
            if (key === undefined) {
              break;
            }
            const result = yield* slackService.takeDmRemovalStep(key);
            results.push(result);
            if (result.kind === "next") {
              dmRemovalsQueued.push(key);
            }
          }
          return results;
        });
      const takeDmPromotions = (limit = 100) =>
        Effect.gen(function* () {
          const results: Array<DmPromotionStepResult> = [];
          while (results.length < limit) {
            const target = dmPromotionsQueued.shift();
            if (target === undefined) {
              break;
            }
            const result = yield* slackService.takeDmPromotionStep(target);
            results.push(result);
            if (result.kind === "next") {
              dmPromotionsQueued.push({
                workspaceId: target.workspaceId,
                afterChannelId: result.afterChannelId,
              });
            }
          }
          return results;
        });
      const takeUploads = (limit = 100) =>
        Effect.gen(function* () {
          const results: Array<FileStepResult> = [];
          while (results.length < limit) {
            const jobId = uploadsQueued.shift();
            if (jobId === undefined) {
              break;
            }
            results.push(yield* slackService.takeUploadStep(jobId));
          }
          return results;
        });
      return yield* use({
        ...team,
        files,
        emojiQueued,
        takeEmojiImport,
        dmRemovalsQueued,
        takeDmRemovals,
        dmPromotionsQueued,
        takeDmPromotions,
        filesQueued,
        takeFiles,
        uploadsQueued,
        takeUploads,
        slack,
        logLines,
        fetchSlack,
        slackService,
        withSetUp,
        queued,
        takeQueued,
        outbound,
        takeOutbound,
        readMarks,
        takeReadMarks,
        queuedAuthors,
        takeAuthors,
        historyQueued,
        takeHistory,
      }).pipe(Effect.provide(Logger.layer([collectLogs])));
    }),
  );

/**
 * Presses Connect as `session` (`purpose` `workspace` unless said):
 * answers the state and the `team` hint in Slack's address, after
 * checking the rest of it.
 */
export const startConnectAnswer = (
  team: SlackTeam,
  session: TestSession,
  purpose: "workspace" | "own" = "workspace",
  workspaceId = team.workspaceId,
) =>
  Effect.gen(function* () {
    const response = yield* team.fetchSlack(
      workspaceSlackConnectPath(workspaceId),
      jsonRequest("POST", session.token, { purpose, desktopBuild: "development" }),
    );
    const started = yield* expectJson(response, 200, SlackConnectStarted);
    const url = new URL(started.authorizeUrl);
    assert.strictEqual(`${url.origin}${url.pathname}`, "https://slack.com/oauth/v2/authorize");
    assert.strictEqual(url.searchParams.get("client_id"), fakeSlackApp.clientId);
    assert.strictEqual(
      url.searchParams.get("user_scope"),
      [...slackRequiredUserScopes, ...slackReadMarkScopes].join(","),
    );
    assert.isNull(url.searchParams.get("scope"));
    assert.strictEqual(url.searchParams.get("redirect_uri"), redirectUri);
    return {
      state: url.searchParams.get("state") ?? "",
      team: url.searchParams.get("team"),
      attemptId: started.attemptId,
    };
  });

/** Presses Connect for the workspace as `session`: answers the state in Slack's address. */
export const startConnect = (
  team: SlackTeam,
  session: TestSession,
  workspaceId = team.workspaceId,
) =>
  startConnectAnswer(team, session, "workspace", workspaceId).pipe(
    Effect.map((answer) => answer.state),
  );

/** Slack sends the browser back: answers the page's response. */
export const callback = (team: SlackTeam, query: Record<string, string>) =>
  team.fetchSlack(`${slackOAuthCallbackPath}?${new URLSearchParams(query).toString()}`);

/** The finish code the page shows, and the app link its button opens. */
export const pageCode = (html: string) => {
  const code = /id="code"[^>]*value="([^"]+)"/.exec(html)?.[1] ?? "";
  const link = /data-link="([^"]+)"/.exec(html)?.[1] ?? "";
  return { code, link };
};

/** Connect, approve at Slack, and read the page: answers the finish code. */
export const connectUntilCode = (
  team: SlackTeam,
  session: TestSession,
  person: { readonly id: string; readonly teamId: string } = team.slack.people.ada,
  workspaceId = team.workspaceId,
  options: { readonly purpose?: "workspace" | "own"; readonly scopes?: string } = {},
) =>
  Effect.gen(function* () {
    const { state, attemptId } = yield* startConnectAnswer(
      team,
      session,
      options.purpose,
      workspaceId,
    );
    const code = team.slack.approve(person, redirectUri, options.scopes);
    const page = yield* callback(team, { code, state });
    assert.strictEqual(page.status, 200);
    assert.strictEqual(page.headers.get("cache-control"), "no-store");
    assert.strictEqual(page.headers.get("referrer-policy"), "no-referrer");
    assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    const html = yield* bodyText(page);
    assert.notInclude(html, "<script>");
    const shown = pageCode(html);
    assert.match(shown.code, /^[A-Za-z0-9_-]{43}$/);
    assert.strictEqual(
      shown.link,
      `zeke-desktop-dev://slack#code=${shown.code}&amp;attempt=${attemptId}`,
    );
    assert.include(html, "Never share this code.");
    return { state, finishCode: shown.code, html };
  });

export const finish = (team: SlackTeam, session: TestSession, code: string) =>
  team.fetchSlack(slackConnectFinishPath, jsonRequest("POST", session.token, { code }));

/** Connects the workspace as `session` with `person`'s Slack account, all the way. */
export const connectWorkspace = (
  team: SlackTeam,
  session: TestSession,
  person: { readonly id: string; readonly teamId: string } = team.slack.people.ada,
) =>
  Effect.gen(function* () {
    const { finishCode } = yield* connectUntilCode(team, session, person);
    return yield* expectJson(yield* finish(team, session, finishCode), 200, SlackConnectFinished);
  });

export const slackChangedFor = (team: Team) =>
  team.recordedRooms.told.filter((entry) => entry.command.kind === "SlackChanged");

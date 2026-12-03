import {
  claimSlackEmojiItems,
  type EncryptedSlackToken,
  failCustomEmojiStore,
  findSlackEmojiImport,
  findSlackEmojiReader,
  finishSlackEmojiImport,
  forgetCustomEmoji,
  listStuckSlackEmojiImports,
  pauseSlackMethod,
  releaseSlackEmojiItems,
  settleSlackEmojiItem,
  type SlackEmojiImportRow,
  type SlackEmojiItem,
  type SlackEmojiSkip,
  slackEmojiItemLeaseSeconds,
  slackPauseLeft,
  startSlackEmojiImport,
  startSlackEmojiItem,
  type WorkspaceMember,
} from "@zeke/db";
import {
  customEmojiSentences,
  type SlackEmojiImport,
  type SlackEmojiImportReadiness,
  SlackEmojiScopeMissing,
  SlackEmojiTryLater,
  type SlackNotConnected,
  type SlackNotSetUp,
  type WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  type WorkspacesUnavailable,
} from "@zeke/shared";
import { customEmojiImageOf } from "@zeke/shared/customEmojiImages";
import { canImportSlackEmoji } from "@zeke/shared/workspacePermissions";
import { DateTime, Duration, Effect, type Redacted, Result } from "effect";
import { customEmojiKey, type FileStore } from "../FileStore.ts";
import {
  databaseFailures,
  runOn,
  workspaceActionNotAllowed,
  workspacesUnavailable,
  writeFailures,
} from "../Workspaces.ts";
import {
  isSlackEmojiAddress,
  type SlackApi,
  type SlackCallFailure,
  SlackMissingScope,
  SlackRateLimited,
  SlackTokenRevoked,
  type SlackTokenRevoked as TokenRevoked,
} from "./slackApi.ts";
import { grantsEmojiRead } from "./slackOAuth.ts";
import { notConnected, notSetUp } from "./slackRefusals.ts";

/**
 * The one-time import of the connected Slack workspace's custom emoji
 * into the workspace's own (issue #99: an owner's decision for a one-time
 * import, pressable again; keeping in step with Slack's `emoji_changed` is
 * a later follow-up). The rules of what is added are `@zeke/db`'s
 * `slackEmojiPlan.ts` and `slackEmojiImports.ts`.
 *
 * - Started by an owner or admin with their own connected Slack account,
 *   which needs `emoji:read`, an optional scope asked for only by their own
 *   connection made for it (`emoji: true`): without it, a refusal whose
 *   sentence says who connects again ({@link SlackEmojiScopeMissing}),
 *   never an error. Slack answering `missing_scope` gives the same refusal.
 * - `emoji.list` is one call, in the request, with that person's token
 *   (through `withStoredToken`, so a dead token marks the account), paced
 *   by `slack_pauses` like every Slack call: a pause or Slack's 429 is
 *   {@link SlackEmojiTryLater}.
 * - The images are fetched in the background, on the history queue
 *   (`{ slackEmojiImportOf }`), a few a step within a time budget, each
 *   only from Slack's emoji host (`isSlackEmojiAddress`: `https`, redirects
 *   by hand within it, at most `customEmojiMaxBytes`, no token), its kind
 *   and size read from its bytes (`customEmojiImageOf`). The import's
 *   state is in Postgres, so a step that stops loses nothing: the hourly
 *   sweep sends an import that has not moved again.
 * - Each step that settled something tells the room `CustomEmojiChanged`,
 *   so apps show the emoji as they land and the import's progress.
 *
 * The steps act for nobody, by the import's id (decision 1's exceptions in
 * `slackEmojiImports.ts`). Nothing here logs a name, an address or an id.
 */

/** How many emoji one step adds at most. */
export const emojiItemsPerStep = 10;

/** How long one step goes on taking items; one past it ends the step with the rest released. */
const stepBudget = Duration.seconds(20);

/** How long a step waits for items another step holds, or after a failure. */
const waitSeconds = 30;

/** What a step of an import answers its queue. */
export type EmojiImportStepResult =
  | { readonly kind: "next" }
  | { readonly kind: "retry"; readonly seconds: number }
  | { readonly kind: "ended" };

/** Slack's method the pause is kept under. */
const listMethod = "emoji.list";

const scopeMissing = new SlackEmojiScopeMissing({
  reason: "scope",
  message: customEmojiSentences.scope,
});

const accountMissing = new SlackEmojiScopeMissing({
  reason: "no-account",
  message: customEmojiSentences.noAccount,
});

const tryLater = (seconds: number) =>
  new SlackEmojiTryLater({
    message: customEmojiSentences.tryLater,
    retryAfterSeconds: Math.max(Math.ceil(seconds), 1),
  });

/** An import's row as the window gets it. */
const toRun = (row: SlackEmojiImportRow): NonNullable<SlackEmojiImport["run"]> => ({
  state: row.state,
  total: row.total,
  added: row.added,
  settled:
    row.added +
    row.skipped.clash +
    row.skipped.name +
    row.skipped.tooLarge +
    row.skipped.unsupported +
    row.skipped.limit +
    row.skipped.failed,
  skipped: row.skipped,
  leftOut: row.leftOut.flatMap((entry) =>
    isSkipReason(entry.reason) ? [{ name: entry.name, reason: entry.reason }] : [],
  ),
  startedAt: DateTime.fromDateUnsafe(row.startedAt),
  finishedAt: row.finishedAt === null ? null : DateTime.fromDateUnsafe(row.finishedAt),
});

const skipReasons: ReadonlyArray<SlackEmojiSkip> = [
  "clash",
  "name",
  "too-large",
  "unsupported",
  "limit",
  "failed",
];

const isSkipReason = (value: string): value is SlackEmojiSkip =>
  skipReasons.some((reason) => reason === value);

export interface SlackEmojiImportDeps {
  readonly run: ReturnType<typeof runOn>;
  /** Whether the server has the Slack app set up. */
  readonly setUp: boolean;
  readonly slackApi: SlackApi;
  /** Where the images go; without it no import runs. */
  readonly store: FileStore["Service"] | undefined;
  /** Runs `call` with the member's stored token, marking it dead as every call does. */
  readonly withMemberToken: <A>(
    member: WorkspaceMember,
    token: EncryptedSlackToken,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) => Effect.Effect<A, SlackCallFailure | TokenRevoked>;
  /** Sends the imports' next steps to the history queue. Never fails. */
  readonly enqueue: (importIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /** Tells the workspace's room `CustomEmojiChanged`, in the background. */
  readonly tellChanged: (workspaceId: string) => Effect.Effect<void>;
}

export const makeSlackEmojiImport = (deps: SlackEmojiImportDeps) => {
  const { run, slackApi, store } = deps;

  /** Where the member stands for an import, and the last import. */
  const status = (
    member: WorkspaceMember,
  ): Effect.Effect<SlackEmojiImport, WorkspacesUnavailable> =>
    Effect.gen(function* () {
      const canImport = canImportSlackEmoji(member.role);
      let readiness: SlackEmojiImportReadiness | null = null;
      if (canImport) {
        if (!deps.setUp) {
          readiness = "not-set-up";
        } else {
          const reader = yield* run(findSlackEmojiReader(member)).pipe(
            Effect.catchTags(databaseFailures),
          );
          readiness = !reader.workspaceConnected
            ? "not-connected"
            : reader.account === undefined
              ? "account-needed"
              : grantsEmojiRead(reader.account.scopes)
                ? "ready"
                : "scope-needed";
        }
      }
      const row = yield* run(findSlackEmojiImport(member)).pipe(Effect.catchTags(databaseFailures));
      return {
        _tag: "SlackEmojiImport" as const,
        canImport,
        readiness,
        run: row === undefined ? null : toRun(row),
      };
    });

  /** Starts an import (see the top of this file), or answers the one running. */
  const start = (
    member: WorkspaceMember,
  ): Effect.Effect<
    SlackEmojiImport,
    | SlackEmojiScopeMissing
    | SlackEmojiTryLater
    | SlackNotSetUp
    | SlackNotConnected
    | WorkspaceActionNotAllowed
    | WorkspaceNotFound
    | WorkspacesUnavailable
  > =>
    Effect.gen(function* () {
      if (!canImportSlackEmoji(member.role)) {
        return yield* workspaceActionNotAllowed;
      }
      if (!deps.setUp) {
        return yield* notSetUp;
      }
      if (store === undefined) {
        return yield* workspacesUnavailable;
      }
      const reader = yield* run(findSlackEmojiReader(member)).pipe(
        Effect.catchTags(databaseFailures),
      );
      if (!reader.workspaceConnected) {
        return yield* notConnected;
      }
      if (reader.account === undefined) {
        return yield* accountMissing;
      }
      if (!grantsEmojiRead(reader.account.scopes)) {
        return yield* scopeMissing;
      }
      const last = yield* run(findSlackEmojiImport(member)).pipe(
        Effect.catchTags(databaseFailures),
      );
      if (last?.state === "running") {
        return yield* status(member);
      }
      const paused = yield* run(slackPauseLeft(member.workspaceId, listMethod)).pipe(
        Effect.catchTags(databaseFailures),
      );
      if (paused > 0) {
        return yield* tryLater(paused);
      }
      const entries = yield* deps
        .withMemberToken(member, reader.account.token, (token) => slackApi.listEmoji(token))
        .pipe(
          Effect.catch(
            (failure): Effect.Effect<never, SlackEmojiScopeMissing | SlackEmojiTryLater> => {
              if (failure instanceof SlackMissingScope) {
                return Effect.fail(scopeMissing);
              }
              if (failure instanceof SlackTokenRevoked) {
                // `withMemberToken` marked the account: it is to connect again.
                return Effect.fail(accountMissing);
              }
              if (failure instanceof SlackRateLimited) {
                return run(
                  pauseSlackMethod(member.workspaceId, listMethod, failure.retryAfterSeconds),
                ).pipe(
                  Effect.ignore,
                  Effect.andThen(Effect.fail(tryLater(failure.retryAfterSeconds))),
                );
              }
              return Effect.fail(tryLater(waitSeconds));
            },
          ),
        );
      const started = yield* run(
        startSlackEmojiImport(member, { entries, isAllowedAddress: isSlackEmojiAddress }),
      ).pipe(Effect.catchTags(writeFailures));
      if (started.started && started.hasItems) {
        yield* deps.enqueue([started.importId]);
      }
      if (started.started) {
        yield* deps.tellChanged(member.workspaceId);
      }
      return yield* status(member);
    });

  /**
   * One item: its image fetched and checked, its row added, its bytes
   * stored, and it counted. Answers whether it added an emoji, or Slack's
   * wait when the host asked for one (the item is then not settled).
   */
  const addItem = (item: SlackEmojiItem, files: FileStore["Service"]) =>
    Effect.gen(function* () {
      const skip = (reason: SlackEmojiSkip) =>
        run(settleSlackEmojiItem(item, { skipped: reason })).pipe(
          Effect.as({ kind: "settled" } as const),
        );
      const fetched = yield* slackApi.emojiImage(item.url).pipe(Effect.result);
      if (Result.isFailure(fetched)) {
        const refused = fetched.failure;
        if (refused.reason === "rate-limited") {
          return { kind: "wait", seconds: refused.retryAfterSeconds } as const;
        }
        return yield* skip(refused.reason);
      }
      const image = customEmojiImageOf(fetched.success);
      if ("problem" in image) {
        return yield* skip(image.problem === "too-large" ? "too-large" : "unsupported");
      }
      const begun = yield* run(startSlackEmojiItem(item, image));
      if (begun.kind !== "storing") {
        return { kind: "settled" } as const;
      }
      const key = customEmojiKey(item.workspaceId, begun.emojiId);
      const stored = yield* files.put(key, fetched.success).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!stored) {
        // The row turns `removing`; its bytes (if any) and the row go now,
        // or with the sweep. The item counts as failed: Import again tries it.
        yield* run(failCustomEmojiStore(begun.emojiId));
        const removed = yield* files.remove([key]).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (removed) {
          yield* run(forgetCustomEmoji([begun.emojiId]));
        }
        return yield* skip("failed");
      }
      const ready = yield* run(settleSlackEmojiItem(item, { addedEmojiId: begun.emojiId }));
      if (!ready) {
        yield* files.remove([key]).pipe(Effect.ignore);
        return { kind: "settled" } as const;
      }
      return { kind: "added" } as const;
    });

  /** One step of an import, for the history queue's consumer. Never fails. */
  const step = (importId: string): Effect.Effect<EmojiImportStepResult> =>
    Effect.gen(function* () {
      if (store === undefined) {
        return { kind: "ended" } as const;
      }
      const claim = yield* run(claimSlackEmojiItems(importId, emojiItemsPerStep));
      if (!claim.running || claim.workspaceId === null) {
        return { kind: "ended" } as const;
      }
      const workspaceId = claim.workspaceId;
      let settledAny = claim.addedNow > 0;
      const started = Date.now();
      let wait: number | undefined;
      const left: Array<string> = [];
      for (const item of claim.items) {
        if (wait !== undefined || Date.now() - started > Duration.toMillis(stepBudget)) {
          left.push(item.name);
          continue;
        }
        const outcome = yield* addItem(item, store);
        if (outcome.kind === "wait") {
          wait = outcome.seconds;
          left.push(item.name);
          continue;
        }
        settledAny = true;
      }
      yield* run(releaseSlackEmojiItems(importId, left));
      if (claim.items.length === 0 && claim.othersHold) {
        return { kind: "retry", seconds: slackEmojiItemLeaseSeconds } as const;
      }
      const done = yield* run(finishSlackEmojiImport(importId));
      if (settledAny || done) {
        yield* deps.tellChanged(workspaceId);
      }
      if (wait !== undefined) {
        return { kind: "retry", seconds: wait } as const;
      }
      return done ? ({ kind: "ended" } as const) : ({ kind: "next" } as const);
    }).pipe(
      Effect.catch(() =>
        Effect.logWarning("A step of a Slack emoji import failed; it is tried again.").pipe(
          Effect.as({ kind: "retry", seconds: waitSeconds } as const),
        ),
      ),
    );

  /** The hourly sweep: sends imports that stopped moving again. Never fails. */
  const sweep = (onlyWorkspaceIds: ReadonlyArray<string> | undefined): Effect.Effect<void> =>
    run(
      listStuckSlackEmojiImports({
        limit: 50,
        ...(onlyWorkspaceIds === undefined ? {} : { onlyWorkspaceIds }),
      }),
    ).pipe(
      Effect.flatMap((stuck) => (stuck.length === 0 ? Effect.void : deps.enqueue(stuck))),
      Effect.catch(() => Effect.logWarning("The Slack emoji import sweep failed.")),
    );

  return { status, start, step, sweep };
};

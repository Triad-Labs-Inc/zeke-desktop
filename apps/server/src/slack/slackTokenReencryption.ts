import {
  Database,
  type DatabaseError,
  type EncryptedSlackToken,
  listSlackAccountsToReencrypt,
  listSlackOAuthAttemptsToReencrypt,
  listSlackTokensToRevokeToReencrypt,
  listSlackWorkspacesToReencrypt,
  reencryptSlackAccountToken,
  reencryptSlackOAuthAttemptBotToken,
  reencryptSlackOAuthAttemptToken,
  reencryptSlackTokenToRevoke,
  reencryptSlackWorkspaceBotToken,
  type SlackAccountTokenCursor,
  type SlackAccountTokenRow,
  type SlackOAuthAttemptTokenRow,
  type SlackTokenToRevokeRow,
  type SlackWorkspaceBotTokenRow,
} from "@zeke/db";
import { Effect } from "effect";
import {
  decryptToken,
  encryptToken,
  importTokenKeyring,
  type SlackTokenUnreadable,
  type TokenKeyringBytes,
  type TokenOwner,
} from "./slackTokens.ts";

/**
 * Batched, idempotent re-encryption for all four encrypted Slack token tables:
 * `slack_accounts`, `slack_workspaces`, `slack_oauth_attempts`, and
 * `slack_tokens_to_revoke`.
 */

export interface SlackTokenReencryptionStore<E = DatabaseError> {
  readonly listAccounts: (input: {
    readonly activeVersion: number;
    readonly batchSize: number;
    readonly after?: SlackAccountTokenCursor;
  }) => Effect.Effect<ReadonlyArray<SlackAccountTokenRow>, E>;
  readonly updateAccount: (input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly previous: EncryptedSlackToken;
    readonly next: EncryptedSlackToken;
  }) => Effect.Effect<boolean, E>;
  readonly listWorkspaces: (input: {
    readonly activeVersion: number;
    readonly batchSize: number;
    readonly afterWorkspaceId?: string;
  }) => Effect.Effect<ReadonlyArray<SlackWorkspaceBotTokenRow>, E>;
  readonly updateWorkspaceBot: (input: {
    readonly workspaceId: string;
    readonly previous: EncryptedSlackToken;
    readonly next: EncryptedSlackToken;
  }) => Effect.Effect<boolean, E>;
  readonly listOAuthAttempts: (input: {
    readonly activeVersion: number;
    readonly batchSize: number;
    readonly afterId?: string;
  }) => Effect.Effect<ReadonlyArray<SlackOAuthAttemptTokenRow>, E>;
  readonly updateOAuthAttemptToken: (input: {
    readonly id: string;
    readonly previous: EncryptedSlackToken;
    readonly next: EncryptedSlackToken;
  }) => Effect.Effect<boolean, E>;
  readonly updateOAuthAttemptBotToken: (input: {
    readonly id: string;
    readonly previous: EncryptedSlackToken;
    readonly next: EncryptedSlackToken;
  }) => Effect.Effect<boolean, E>;
  readonly listTokensToRevoke: (input: {
    readonly activeVersion: number;
    readonly batchSize: number;
    readonly afterId?: string;
  }) => Effect.Effect<ReadonlyArray<SlackTokenToRevokeRow>, E>;
  readonly updateTokenToRevoke: (input: {
    readonly id: string;
    readonly previous: EncryptedSlackToken;
    readonly next: EncryptedSlackToken;
  }) => Effect.Effect<boolean, E>;
}

export interface TableReencryptionStats {
  readonly scanned: number;
  readonly updated: number;
  readonly skipped: number;
}

export interface SlackTokenReencryptionSummary {
  readonly activeVersion: number;
  readonly dryRun: boolean;
  readonly batchSize: number;
  readonly tables: {
    readonly slack_accounts: TableReencryptionStats;
    readonly slack_workspaces: TableReencryptionStats;
    readonly slack_oauth_attempts: TableReencryptionStats;
    readonly slack_tokens_to_revoke: TableReencryptionStats;
  };
  readonly totals: TableReencryptionStats;
}

export interface ReencryptSlackTokensOptions {
  readonly dryRun?: boolean;
  readonly batchSize?: number;
}

const defaultBatchSize = 100;

/** Builds a {@link SlackTokenReencryptionStore} backed by a `@zeke/db` {@link Database}. */
export const makeDatabaseSlackTokenReencryptionStore = (
  database: Database["Service"],
): SlackTokenReencryptionStore => {
  const provide = <A, E>(effect: Effect.Effect<A, E, Database>): Effect.Effect<A, E> =>
    Effect.provideService(effect, Database, database);

  return {
    listAccounts: (input) => provide(listSlackAccountsToReencrypt(input)),
    updateAccount: (input) => provide(reencryptSlackAccountToken(input)),
    listWorkspaces: (input) => provide(listSlackWorkspacesToReencrypt(input)),
    updateWorkspaceBot: (input) => provide(reencryptSlackWorkspaceBotToken(input)),
    listOAuthAttempts: (input) => provide(listSlackOAuthAttemptsToReencrypt(input)),
    updateOAuthAttemptToken: (input) => provide(reencryptSlackOAuthAttemptToken(input)),
    updateOAuthAttemptBotToken: (input) => provide(reencryptSlackOAuthAttemptBotToken(input)),
    listTokensToRevoke: (input) => provide(listSlackTokensToRevokeToReencrypt(input)),
    updateTokenToRevoke: (input) => provide(reencryptSlackTokenToRevoke(input)),
  };
};

/**
 * Re-encrypts every Slack token whose `keyVersion` differs from
 * `keyringBytes.activeVersion`. In `dryRun` mode, every candidate is still
 * decrypted to verify readability, without writing any updates.
 */
export const reencryptSlackTokens = <E>(
  store: SlackTokenReencryptionStore<E>,
  keyringBytes: TokenKeyringBytes,
  options: ReencryptSlackTokensOptions = {},
): Effect.Effect<SlackTokenReencryptionSummary, E | SlackTokenUnreadable> =>
  Effect.gen(function* () {
    const dryRun = options.dryRun ?? false;
    const batchSize = options.batchSize ?? defaultBatchSize;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
      return yield* Effect.die(new Error("batchSize must be a positive integer."));
    }

    const keyring = yield* Effect.promise(() => importTokenKeyring(keyringBytes));
    const activeVersion = keyring.activeVersion;

    const rotateOne = (
      stored: EncryptedSlackToken,
      owner: TokenOwner,
      apply: (next: EncryptedSlackToken) => Effect.Effect<boolean, E>,
    ): Effect.Effect<"updated" | "skipped" | "dry-run", E | SlackTokenUnreadable> =>
      Effect.gen(function* () {
        const plaintext = yield* decryptToken(keyring, stored, owner);
        if (dryRun) {
          return "dry-run" as const;
        }
        const next = yield* encryptToken(keyring, plaintext, owner);
        const applied = yield* apply(next);
        return applied ? ("updated" as const) : ("skipped" as const);
      });

    // 1. slack_accounts
    let accountScanned = 0;
    let accountUpdated = 0;
    let accountSkipped = 0;
    let accountCursor: SlackAccountTokenCursor | undefined;
    while (true) {
      const batch = yield* store.listAccounts({
        activeVersion,
        batchSize,
        ...(accountCursor === undefined ? {} : { after: accountCursor }),
      });
      if (batch.length === 0) {
        break;
      }
      for (const row of batch) {
        if (row.token.keyVersion === activeVersion) {
          continue;
        }
        accountScanned += 1;
        const outcome = yield* rotateOne(
          row.token,
          { workspaceId: row.workspaceId, userId: row.userId },
          (next) =>
            store.updateAccount({
              workspaceId: row.workspaceId,
              userId: row.userId,
              previous: row.token,
              next,
            }),
        );
        if (outcome === "updated") {
          accountUpdated += 1;
        } else if (outcome === "skipped") {
          accountSkipped += 1;
        }
      }
      const last = batch.at(-1);
      if (last === undefined || batch.length < batchSize) {
        break;
      }
      accountCursor = { workspaceId: last.workspaceId, userId: last.userId };
    }

    // 2. slack_workspaces (bot tokens)
    let workspaceScanned = 0;
    let workspaceUpdated = 0;
    let workspaceSkipped = 0;
    let workspaceCursor: string | undefined;
    while (true) {
      const batch = yield* store.listWorkspaces({
        activeVersion,
        batchSize,
        ...(workspaceCursor === undefined ? {} : { afterWorkspaceId: workspaceCursor }),
      });
      if (batch.length === 0) {
        break;
      }
      for (const row of batch) {
        if (row.token.keyVersion === activeVersion) {
          continue;
        }
        workspaceScanned += 1;
        const outcome = yield* rotateOne(
          row.token,
          { kind: "bot", workspaceId: row.workspaceId, slackTeamId: row.slackTeamId },
          (next) =>
            store.updateWorkspaceBot({
              workspaceId: row.workspaceId,
              previous: row.token,
              next,
            }),
        );
        if (outcome === "updated") {
          workspaceUpdated += 1;
        } else if (outcome === "skipped") {
          workspaceSkipped += 1;
        }
      }
      const last = batch.at(-1);
      if (last === undefined || batch.length < batchSize) {
        break;
      }
      workspaceCursor = last.workspaceId;
    }

    // 3. slack_oauth_attempts (user + bot tokens)
    let attemptScanned = 0;
    let attemptUpdated = 0;
    let attemptSkipped = 0;
    let attemptCursor: string | undefined;
    while (true) {
      const batch = yield* store.listOAuthAttempts({
        activeVersion,
        batchSize,
        ...(attemptCursor === undefined ? {} : { afterId: attemptCursor }),
      });
      if (batch.length === 0) {
        break;
      }
      for (const row of batch) {
        if (row.token !== undefined && row.token.keyVersion !== activeVersion) {
          attemptScanned += 1;
          const previous = row.token;
          const outcome = yield* rotateOne(
            previous,
            { workspaceId: row.workspaceId, userId: row.userId },
            (next) => store.updateOAuthAttemptToken({ id: row.id, previous, next }),
          );
          if (outcome === "updated") {
            attemptUpdated += 1;
          } else if (outcome === "skipped") {
            attemptSkipped += 1;
          }
        }
        if (
          row.botToken !== undefined &&
          row.botToken.keyVersion !== activeVersion &&
          row.slackTeamId !== null
        ) {
          attemptScanned += 1;
          const previous = row.botToken;
          const outcome = yield* rotateOne(
            previous,
            { kind: "bot", workspaceId: row.workspaceId, slackTeamId: row.slackTeamId },
            (next) => store.updateOAuthAttemptBotToken({ id: row.id, previous, next }),
          );
          if (outcome === "updated") {
            attemptUpdated += 1;
          } else if (outcome === "skipped") {
            attemptSkipped += 1;
          }
        }
      }
      const last = batch.at(-1);
      if (last === undefined || batch.length < batchSize) {
        break;
      }
      attemptCursor = last.id;
    }

    // 4. slack_tokens_to_revoke
    let revokeScanned = 0;
    let revokeUpdated = 0;
    let revokeSkipped = 0;
    let revokeCursor: string | undefined;
    while (true) {
      const batch = yield* store.listTokensToRevoke({
        activeVersion,
        batchSize,
        ...(revokeCursor === undefined ? {} : { afterId: revokeCursor }),
      });
      if (batch.length === 0) {
        break;
      }
      for (const row of batch) {
        if (row.token.keyVersion === activeVersion) {
          continue;
        }
        if (row.kind === "bot" && row.slackTeamId === null) {
          revokeSkipped += 1;
          continue;
        }
        revokeScanned += 1;
        const owner: TokenOwner =
          row.kind === "bot" && row.slackTeamId !== null
            ? { kind: "bot", workspaceId: row.workspaceId, slackTeamId: row.slackTeamId }
            : { workspaceId: row.workspaceId, userId: row.userId };
        const outcome = yield* rotateOne(row.token, owner, (next) =>
          store.updateTokenToRevoke({ id: row.id, previous: row.token, next }),
        );
        if (outcome === "updated") {
          revokeUpdated += 1;
        } else if (outcome === "skipped") {
          revokeSkipped += 1;
        }
      }
      const last = batch.at(-1);
      if (last === undefined || batch.length < batchSize) {
        break;
      }
      revokeCursor = last.id;
    }

    const tables = {
      slack_accounts: {
        scanned: accountScanned,
        updated: accountUpdated,
        skipped: accountSkipped,
      },
      slack_workspaces: {
        scanned: workspaceScanned,
        updated: workspaceUpdated,
        skipped: workspaceSkipped,
      },
      slack_oauth_attempts: {
        scanned: attemptScanned,
        updated: attemptUpdated,
        skipped: attemptSkipped,
      },
      slack_tokens_to_revoke: {
        scanned: revokeScanned,
        updated: revokeUpdated,
        skipped: revokeSkipped,
      },
    };

    return {
      activeVersion,
      dryRun,
      batchSize,
      tables,
      totals: {
        scanned: accountScanned + workspaceScanned + attemptScanned + revokeScanned,
        updated: accountUpdated + workspaceUpdated + attemptUpdated + revokeUpdated,
        skipped: accountSkipped + workspaceSkipped + attemptSkipped + revokeSkipped,
      },
    };
  });

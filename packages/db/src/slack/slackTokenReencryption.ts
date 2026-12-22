import { and, asc, eq, gt, isNotNull, ne, or } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf, toDatabaseError, type DatabaseError } from "../Database.ts";
import {
  slackAccounts,
  slackOAuthAttempts,
  slackTokensToRevoke,
  slackWorkspaces,
} from "../schema.ts";
import type { EncryptedSlackToken } from "./slackConnections.ts";

/**
 * Batched keyset-paginated reads and compare-and-swap (CAS) updates for
 * re-encrypting Slack tokens across key versions without downtime.
 *
 * Every update guards on the previous ciphertext, IV, and key version in its
 * `WHERE` clause so concurrent token writes are never clobbered.
 */

export interface SlackAccountTokenCursor {
  readonly workspaceId: string;
  readonly userId: string;
}

export interface SlackAccountTokenRow {
  readonly workspaceId: string;
  readonly userId: string;
  readonly token: EncryptedSlackToken;
}

export interface SlackWorkspaceBotTokenRow {
  readonly workspaceId: string;
  readonly slackTeamId: string;
  readonly token: EncryptedSlackToken;
}

export interface SlackOAuthAttemptTokenRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly slackTeamId: string | null;
  readonly token: EncryptedSlackToken | undefined;
  readonly botToken: EncryptedSlackToken | undefined;
}

export interface SlackTokenToRevokeRow {
  readonly id: string;
  readonly kind: "user" | "bot";
  readonly workspaceId: string;
  readonly userId: string;
  readonly slackTeamId: string | null;
  readonly token: EncryptedSlackToken;
}

export const listSlackAccountsToReencrypt = (input: {
  readonly activeVersion: number;
  readonly batchSize: number;
  readonly after?: SlackAccountTokenCursor;
}): Effect.Effect<ReadonlyArray<SlackAccountTokenRow>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const conditions = [
      isNotNull(slackAccounts.tokenCiphertext),
      isNotNull(slackAccounts.tokenIv),
      isNotNull(slackAccounts.tokenKeyVersion),
      ne(slackAccounts.tokenKeyVersion, input.activeVersion),
    ];
    if (input.after !== undefined) {
      const after = input.after;
      const cursorCondition = or(
        gt(slackAccounts.workspaceId, after.workspaceId),
        and(
          eq(slackAccounts.workspaceId, after.workspaceId),
          gt(slackAccounts.userId, after.userId),
        ),
      );
      if (cursorCondition !== undefined) {
        conditions.push(cursorCondition);
      }
    }
    const rows = yield* drizzle
      .select({
        workspaceId: slackAccounts.workspaceId,
        userId: slackAccounts.userId,
        ciphertext: slackAccounts.tokenCiphertext,
        iv: slackAccounts.tokenIv,
        keyVersion: slackAccounts.tokenKeyVersion,
      })
      .from(slackAccounts)
      .where(and(...conditions))
      .orderBy(asc(slackAccounts.workspaceId), asc(slackAccounts.userId))
      .limit(input.batchSize)
      .pipe(Effect.mapError(toDatabaseError));

    const results: Array<SlackAccountTokenRow> = [];
    for (const row of rows) {
      if (row.ciphertext !== null && row.iv !== null && row.keyVersion !== null) {
        results.push({
          workspaceId: row.workspaceId,
          userId: row.userId,
          token: {
            ciphertext: row.ciphertext,
            iv: row.iv,
            keyVersion: row.keyVersion,
          },
        });
      }
    }
    return results;
  });

export const reencryptSlackAccountToken = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly previous: EncryptedSlackToken;
  readonly next: EncryptedSlackToken;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const updated = yield* drizzle
      .update(slackAccounts)
      .set({
        tokenCiphertext: input.next.ciphertext,
        tokenIv: input.next.iv,
        tokenKeyVersion: input.next.keyVersion,
      })
      .where(
        and(
          eq(slackAccounts.workspaceId, input.workspaceId),
          eq(slackAccounts.userId, input.userId),
          eq(slackAccounts.tokenCiphertext, input.previous.ciphertext),
          eq(slackAccounts.tokenIv, input.previous.iv),
          eq(slackAccounts.tokenKeyVersion, input.previous.keyVersion),
        ),
      )
      .returning({ workspaceId: slackAccounts.workspaceId })
      .pipe(Effect.mapError(toDatabaseError));
    return updated.length > 0;
  });

export const listSlackWorkspacesToReencrypt = (input: {
  readonly activeVersion: number;
  readonly batchSize: number;
  readonly afterWorkspaceId?: string;
}): Effect.Effect<ReadonlyArray<SlackWorkspaceBotTokenRow>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const conditions = [
      isNotNull(slackWorkspaces.botTokenCiphertext),
      isNotNull(slackWorkspaces.botTokenIv),
      isNotNull(slackWorkspaces.botTokenKeyVersion),
      ne(slackWorkspaces.botTokenKeyVersion, input.activeVersion),
    ];
    if (input.afterWorkspaceId !== undefined) {
      conditions.push(gt(slackWorkspaces.workspaceId, input.afterWorkspaceId));
    }
    const rows = yield* drizzle
      .select({
        workspaceId: slackWorkspaces.workspaceId,
        slackTeamId: slackWorkspaces.slackTeamId,
        ciphertext: slackWorkspaces.botTokenCiphertext,
        iv: slackWorkspaces.botTokenIv,
        keyVersion: slackWorkspaces.botTokenKeyVersion,
      })
      .from(slackWorkspaces)
      .where(and(...conditions))
      .orderBy(asc(slackWorkspaces.workspaceId))
      .limit(input.batchSize)
      .pipe(Effect.mapError(toDatabaseError));

    const results: Array<SlackWorkspaceBotTokenRow> = [];
    for (const row of rows) {
      if (row.ciphertext !== null && row.iv !== null && row.keyVersion !== null) {
        results.push({
          workspaceId: row.workspaceId,
          slackTeamId: row.slackTeamId,
          token: {
            ciphertext: row.ciphertext,
            iv: row.iv,
            keyVersion: row.keyVersion,
          },
        });
      }
    }
    return results;
  });

export const reencryptSlackWorkspaceBotToken = (input: {
  readonly workspaceId: string;
  readonly previous: EncryptedSlackToken;
  readonly next: EncryptedSlackToken;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const updated = yield* drizzle
      .update(slackWorkspaces)
      .set({
        botTokenCiphertext: input.next.ciphertext,
        botTokenIv: input.next.iv,
        botTokenKeyVersion: input.next.keyVersion,
      })
      .where(
        and(
          eq(slackWorkspaces.workspaceId, input.workspaceId),
          eq(slackWorkspaces.botTokenCiphertext, input.previous.ciphertext),
          eq(slackWorkspaces.botTokenIv, input.previous.iv),
          eq(slackWorkspaces.botTokenKeyVersion, input.previous.keyVersion),
        ),
      )
      .returning({ workspaceId: slackWorkspaces.workspaceId })
      .pipe(Effect.mapError(toDatabaseError));
    return updated.length > 0;
  });

export const listSlackOAuthAttemptsToReencrypt = (input: {
  readonly activeVersion: number;
  readonly batchSize: number;
  readonly afterId?: string;
}): Effect.Effect<ReadonlyArray<SlackOAuthAttemptTokenRow>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const userNeedsRotate = and(
      isNotNull(slackOAuthAttempts.tokenCiphertext),
      isNotNull(slackOAuthAttempts.tokenIv),
      isNotNull(slackOAuthAttempts.tokenKeyVersion),
      ne(slackOAuthAttempts.tokenKeyVersion, input.activeVersion),
    );
    const botNeedsRotate = and(
      isNotNull(slackOAuthAttempts.botTokenCiphertext),
      isNotNull(slackOAuthAttempts.botTokenIv),
      isNotNull(slackOAuthAttempts.botTokenKeyVersion),
      ne(slackOAuthAttempts.botTokenKeyVersion, input.activeVersion),
    );
    const needsRotate = or(userNeedsRotate, botNeedsRotate);
    const conditions = needsRotate === undefined ? [] : [needsRotate];
    if (input.afterId !== undefined) {
      conditions.push(gt(slackOAuthAttempts.id, input.afterId));
    }
    const rows = yield* drizzle
      .select({
        id: slackOAuthAttempts.id,
        workspaceId: slackOAuthAttempts.workspaceId,
        userId: slackOAuthAttempts.userId,
        slackTeamId: slackOAuthAttempts.slackTeamId,
        tokenCiphertext: slackOAuthAttempts.tokenCiphertext,
        tokenIv: slackOAuthAttempts.tokenIv,
        tokenKeyVersion: slackOAuthAttempts.tokenKeyVersion,
        botTokenCiphertext: slackOAuthAttempts.botTokenCiphertext,
        botTokenIv: slackOAuthAttempts.botTokenIv,
        botTokenKeyVersion: slackOAuthAttempts.botTokenKeyVersion,
      })
      .from(slackOAuthAttempts)
      .where(and(...conditions))
      .orderBy(asc(slackOAuthAttempts.id))
      .limit(input.batchSize)
      .pipe(Effect.mapError(toDatabaseError));

    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspaceId,
      userId: row.userId,
      slackTeamId: row.slackTeamId,
      token:
        row.tokenCiphertext !== null && row.tokenIv !== null && row.tokenKeyVersion !== null
          ? {
              ciphertext: row.tokenCiphertext,
              iv: row.tokenIv,
              keyVersion: row.tokenKeyVersion,
            }
          : undefined,
      botToken:
        row.botTokenCiphertext !== null &&
        row.botTokenIv !== null &&
        row.botTokenKeyVersion !== null
          ? {
              ciphertext: row.botTokenCiphertext,
              iv: row.botTokenIv,
              keyVersion: row.botTokenKeyVersion,
            }
          : undefined,
    }));
  });

export const reencryptSlackOAuthAttemptToken = (input: {
  readonly id: string;
  readonly previous: EncryptedSlackToken;
  readonly next: EncryptedSlackToken;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const updated = yield* drizzle
      .update(slackOAuthAttempts)
      .set({
        tokenCiphertext: input.next.ciphertext,
        tokenIv: input.next.iv,
        tokenKeyVersion: input.next.keyVersion,
      })
      .where(
        and(
          eq(slackOAuthAttempts.id, input.id),
          eq(slackOAuthAttempts.tokenCiphertext, input.previous.ciphertext),
          eq(slackOAuthAttempts.tokenIv, input.previous.iv),
          eq(slackOAuthAttempts.tokenKeyVersion, input.previous.keyVersion),
        ),
      )
      .returning({ id: slackOAuthAttempts.id })
      .pipe(Effect.mapError(toDatabaseError));
    return updated.length > 0;
  });

export const reencryptSlackOAuthAttemptBotToken = (input: {
  readonly id: string;
  readonly previous: EncryptedSlackToken;
  readonly next: EncryptedSlackToken;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const updated = yield* drizzle
      .update(slackOAuthAttempts)
      .set({
        botTokenCiphertext: input.next.ciphertext,
        botTokenIv: input.next.iv,
        botTokenKeyVersion: input.next.keyVersion,
      })
      .where(
        and(
          eq(slackOAuthAttempts.id, input.id),
          eq(slackOAuthAttempts.botTokenCiphertext, input.previous.ciphertext),
          eq(slackOAuthAttempts.botTokenIv, input.previous.iv),
          eq(slackOAuthAttempts.botTokenKeyVersion, input.previous.keyVersion),
        ),
      )
      .returning({ id: slackOAuthAttempts.id })
      .pipe(Effect.mapError(toDatabaseError));
    return updated.length > 0;
  });

export const listSlackTokensToRevokeToReencrypt = (input: {
  readonly activeVersion: number;
  readonly batchSize: number;
  readonly afterId?: string;
}): Effect.Effect<ReadonlyArray<SlackTokenToRevokeRow>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const conditions = [ne(slackTokensToRevoke.tokenKeyVersion, input.activeVersion)];
    if (input.afterId !== undefined) {
      conditions.push(gt(slackTokensToRevoke.id, input.afterId));
    }
    const rows = yield* drizzle
      .select({
        id: slackTokensToRevoke.id,
        kind: slackTokensToRevoke.kind,
        workspaceId: slackTokensToRevoke.workspaceId,
        userId: slackTokensToRevoke.userId,
        slackTeamId: slackTokensToRevoke.slackTeamId,
        ciphertext: slackTokensToRevoke.tokenCiphertext,
        iv: slackTokensToRevoke.tokenIv,
        keyVersion: slackTokensToRevoke.tokenKeyVersion,
      })
      .from(slackTokensToRevoke)
      .where(and(...conditions))
      .orderBy(asc(slackTokensToRevoke.id))
      .limit(input.batchSize)
      .pipe(Effect.mapError(toDatabaseError));

    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      workspaceId: row.workspaceId,
      userId: row.userId,
      slackTeamId: row.slackTeamId,
      token: {
        ciphertext: row.ciphertext,
        iv: row.iv,
        keyVersion: row.keyVersion,
      },
    }));
  });

export const reencryptSlackTokenToRevoke = (input: {
  readonly id: string;
  readonly previous: EncryptedSlackToken;
  readonly next: EncryptedSlackToken;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const updated = yield* drizzle
      .update(slackTokensToRevoke)
      .set({
        tokenCiphertext: input.next.ciphertext,
        tokenIv: input.next.iv,
        tokenKeyVersion: input.next.keyVersion,
      })
      .where(
        and(
          eq(slackTokensToRevoke.id, input.id),
          eq(slackTokensToRevoke.tokenCiphertext, input.previous.ciphertext),
          eq(slackTokensToRevoke.tokenIv, input.previous.iv),
          eq(slackTokensToRevoke.tokenKeyVersion, input.previous.keyVersion),
        ),
      )
      .returning({ id: slackTokensToRevoke.id })
      .pipe(Effect.mapError(toDatabaseError));
    return updated.length > 0;
  });

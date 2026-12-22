import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { securityAuditEvents, type SecurityAuditOutcome } from "./schema.ts";

/**
 * Append-only security audit log operations (`security_audit_events`).
 *
 * Administrative mutations call {@link insertSecurityAuditEventTx} inside their
 * own transaction so a mutation cannot commit without its audit record.
 * Non-transactional security events (such as authentication failures) call
 * {@link recordSecurityAuditEvent}.
 */

export const auditServiceName = "zeke-desktop";

export type SecurityAuditAction =
  "member.role_changed" | "member.removed" | "member.left" | "workspace.deleted" | "auth.failed";

export interface AuditContext {
  readonly correlationId?: string | null | undefined;
}

export interface SecurityAuditEventInput {
  readonly service?: string;
  readonly actorId?: string | null | undefined;
  readonly workspaceId?: string | null | undefined;
  readonly targetResourceId?: string | null | undefined;
  readonly action: SecurityAuditAction;
  readonly outcome: SecurityAuditOutcome;
  readonly correlationId?: string | null | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

export interface SecurityAuditEventRow {
  readonly id: string;
  readonly occurredAt: Date;
  readonly service: string;
  readonly actorId: string | null;
  readonly workspaceId: string | null;
  readonly targetResourceId: string | null;
  readonly action: string;
  readonly outcome: SecurityAuditOutcome;
  readonly correlationId: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
}

const sensitiveKeyPattern =
  /(secret|token|password|passwd|authorization|cookie|credential|private[_-]?key|api[_-]?key|email|session[_-]?id)/i;

const maxMetadataDepth = 4;
const maxMetadataKeys = 32;
const maxStringLength = 512;

const sanitizeObject = (value: object, depth: number): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, entry] of Object.entries(value)) {
    if (count >= maxMetadataKeys) {
      break;
    }
    if (sensitiveKeyPattern.test(key)) {
      continue;
    }
    const cleaned = sanitizeValue(entry, depth + 1);
    if (cleaned !== undefined) {
      out[key] = cleaned;
      count += 1;
    }
  }
  return out;
};

const sanitizeValue = (value: unknown, depth: number): unknown => {
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    return value.length > maxStringLength ? value.slice(0, maxStringLength) : value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (depth >= maxMetadataDepth) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, maxMetadataKeys)
      .map((entry) => sanitizeValue(entry, depth + 1))
      .filter((entry) => entry !== undefined);
  }
  if (typeof value === "object") {
    return sanitizeObject(value, depth);
  }
  return undefined;
};

/**
 * Strips secrets, tokens, passwords, cookies, emails, and non-JSON values so
 * audit payloads never retain credentials or unnecessary personal data.
 */
export const sanitizeAuditMetadata = (
  metadata: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> => {
  if (metadata === undefined) {
    return {};
  }
  return sanitizeObject(metadata, 0);
};

const toInsertValues = (input: SecurityAuditEventInput) => ({
  service: input.service ?? auditServiceName,
  actorId: input.actorId ?? null,
  workspaceId: input.workspaceId ?? null,
  targetResourceId: input.targetResourceId ?? null,
  action: input.action,
  outcome: input.outcome,
  correlationId: input.correlationId ?? null,
  metadata: sanitizeAuditMetadata(input.metadata),
});

/**
 * Inserts one immutable audit row inside an existing database transaction so
 * the audit record commits or rolls back atomically with the state change.
 */
export const insertSecurityAuditEventTx = (
  tx: Transaction,
  input: SecurityAuditEventInput,
): Effect.Effect<SecurityAuditEventRow, DatabaseError> =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .insert(securityAuditEvents)
      .values(toInsertValues(input))
      .returning()
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* Effect.die(new Error("An audit insert returned no row."));
    }
    return row;
  });

/**
 * Records a standalone immutable security audit event (such as an
 * authentication failure) outside of a business mutation transaction.
 */
export const recordSecurityAuditEvent = (
  input: SecurityAuditEventInput,
): Effect.Effect<SecurityAuditEventRow, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .insert(securityAuditEvents)
      .values(toInsertValues(input))
      .returning()
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* Effect.die(new Error("An audit insert returned no row."));
    }
    return row;
  }).pipe(Effect.withSpan("recordSecurityAuditEvent"));

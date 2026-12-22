import { auditServiceName, sanitizeAuditMetadata, type SecurityAuditOutcome } from "@zeke/db";
import { Effect } from "effect";

/**
 * Structured JSON security event export for Cloudflare Logpush / SIEM sinks.
 *
 * Emits one JSON line per security event to Worker stdout (`console.log`) so
 * Cloudflare Logpush ships it to the configured SIEM alerting sink within
 * seconds. Failures here never throw or block database transactions, because
 * the append-only `security_audit_events` table is the primary durable record.
 */

export type SecurityAlertCategory =
  | "repeated_auth_failure"
  | "workspace_deletion"
  | "privilege_escalation"
  | "member_removal"
  | "audit";

export type SecurityLogSeverity = "info" | "warn" | "high";

export interface SecurityLogInput {
  readonly eventId?: string;
  readonly occurredAt?: string;
  readonly service?: string;
  readonly actorId?: string | null | undefined;
  readonly workspaceId?: string | null | undefined;
  readonly targetResourceId?: string | null | undefined;
  readonly action: string;
  readonly outcome: SecurityAuditOutcome;
  readonly correlationId?: string | null | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

export interface SecuritySiemPayload {
  readonly eventType: "security_audit";
  readonly eventId: string;
  readonly occurredAt: string;
  readonly service: string;
  readonly actorId: string | null;
  readonly workspaceId: string | null;
  readonly targetResourceId: string | null;
  readonly action: string;
  readonly outcome: SecurityAuditOutcome;
  readonly correlationId: string | null;
  readonly severity: SecurityLogSeverity;
  readonly alertCategory: SecurityAlertCategory;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export const classifySecurityEvent = (
  action: string,
  metadata: Readonly<Record<string, unknown>>,
): { readonly severity: SecurityLogSeverity; readonly alertCategory: SecurityAlertCategory } => {
  if (action === "auth.failed") {
    return { severity: "warn", alertCategory: "repeated_auth_failure" };
  }
  if (action === "workspace.deleted") {
    return { severity: "high", alertCategory: "workspace_deletion" };
  }
  if (action === "member.role_changed" && metadata["privilegeEscalation"] === true) {
    return { severity: "high", alertCategory: "privilege_escalation" };
  }
  if (action === "member.removed") {
    return { severity: "info", alertCategory: "member_removal" };
  }
  return { severity: "info", alertCategory: "audit" };
};

export const formatSecuritySiemEvent = (input: SecurityLogInput): SecuritySiemPayload => {
  const metadata = sanitizeAuditMetadata(input.metadata);
  const { severity, alertCategory } = classifySecurityEvent(input.action, metadata);
  return {
    eventType: "security_audit",
    eventId: input.eventId ?? crypto.randomUUID(),
    occurredAt: input.occurredAt ?? new Date().toISOString(),
    service: input.service ?? auditServiceName,
    actorId: input.actorId ?? null,
    workspaceId: input.workspaceId ?? null,
    targetResourceId: input.targetResourceId ?? null,
    action: input.action,
    outcome: input.outcome,
    correlationId: input.correlationId ?? null,
    severity,
    alertCategory,
    metadata,
  };
};

/**
 * Extracts a request correlation ID from Cloudflare's `cf-ray` header or
 * `x-request-id`, falling back to a fresh UUID.
 */
export const correlationIdFromHeaders = (
  headers: Readonly<Record<string, string | undefined>>,
): string => {
  const raw = headers["cf-ray"] ?? headers["x-request-id"];
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && trimmed.length <= 128) {
      return trimmed;
    }
  }
  return crypto.randomUUID();
};

/**
 * Emits a structured JSON security event to Worker stdout for Cloudflare
 * Logpush SIEM ingestion. Never fails or blocks the caller.
 */
export const emitSecurityLog = (
  input: SecurityLogInput,
  writeLine: (line: string) => void = (line) => {
    console.log(line);
  },
): Effect.Effect<void> =>
  Effect.sync(() => {
    try {
      const payload = formatSecuritySiemEvent(input);
      writeLine(JSON.stringify(payload));
    } catch {
      // Failed SIEM log emission must never block core database transactions or responses.
    }
  });

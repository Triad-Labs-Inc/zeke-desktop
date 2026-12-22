import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  classifySecurityEvent,
  correlationIdFromHeaders,
  emitSecurityLog,
  formatSecuritySiemEvent,
} from "../src/securityLog.ts";

describe("securityLog", () => {
  it("classifies SIEM alerting categories for auth failures, deletions, and escalations", () => {
    assert.deepStrictEqual(classifySecurityEvent("auth.failed", {}), {
      severity: "warn",
      alertCategory: "repeated_auth_failure",
    });
    assert.deepStrictEqual(classifySecurityEvent("workspace.deleted", {}), {
      severity: "high",
      alertCategory: "workspace_deletion",
    });
    assert.deepStrictEqual(
      classifySecurityEvent("member.role_changed", { privilegeEscalation: true }),
      {
        severity: "high",
        alertCategory: "privilege_escalation",
      },
    );
    assert.deepStrictEqual(
      classifySecurityEvent("member.role_changed", { privilegeEscalation: false }),
      {
        severity: "info",
        alertCategory: "audit",
      },
    );
  });

  it("formats sanitized structured JSON payloads without secrets or PII", () => {
    const payload = formatSecuritySiemEvent({
      actorId: "user_1",
      workspaceId: "00000000-0000-0000-0000-000000000001",
      targetResourceId: "user_2",
      action: "member.role_changed",
      outcome: "success",
      correlationId: "ray-123",
      metadata: {
        newRole: "admin",
        privilegeEscalation: true,
        sessionToken: "secret-token",
        email: "user@example.com",
      },
    });
    assert.strictEqual(payload.eventType, "security_audit");
    assert.strictEqual(payload.service, "zeke-desktop");
    assert.strictEqual(payload.alertCategory, "privilege_escalation");
    assert.strictEqual(payload.severity, "high");
    assert.deepStrictEqual(payload.metadata, {
      newRole: "admin",
      privilegeEscalation: true,
    });
  });

  it("extracts cf-ray or x-request-id for correlation IDs", () => {
    assert.strictEqual(correlationIdFromHeaders({ "cf-ray": "abc123-SJC" }), "abc123-SJC");
    assert.strictEqual(correlationIdFromHeaders({ "x-request-id": "req-456" }), "req-456");
    assert.isTrue(correlationIdFromHeaders({}).length > 0);
  });

  it.effect("swallows SIEM sink write errors so core requests never fail", () =>
    Effect.gen(function* () {
      const lines: Array<string> = [];
      yield* emitSecurityLog(
        {
          action: "workspace.deleted",
          outcome: "success",
          actorId: "owner_1",
          targetResourceId: "ws_1",
        },
        (line) => {
          lines.push(line);
        },
      );
      assert.strictEqual(lines.length, 1);
      const parsed: unknown = JSON.parse(lines[0] ?? "{}");
      assert.isTrue(typeof parsed === "object" && parsed !== null);
      if (typeof parsed === "object" && parsed !== null) {
        assert.strictEqual(Reflect.get(parsed, "eventType"), "security_audit");
        assert.strictEqual(Reflect.get(parsed, "action"), "workspace.deleted");
      }

      yield* emitSecurityLog(
        {
          action: "auth.failed",
          outcome: "failure",
        },
        () => {
          throw new Error("sink unavailable");
        },
      );
    }),
  );
});

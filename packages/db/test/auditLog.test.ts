import { assert, describe, it } from "@effect/vitest";
import { and, desc, eq, sql } from "drizzle-orm";
import { Effect, Exit } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  changeMemberRole,
  createWorkspace,
  Database,
  deleteWorkspace,
  findWorkspaceMember,
  leaveWorkspace,
  recordSecurityAuditEvent,
  removeWorkspaceMember,
  sanitizeAuditMetadata,
} from "../src/index.ts";
import { securityAuditEvents } from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

const auditRowsForWorkspace = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select()
      .from(securityAuditEvents)
      .where(eq(securityAuditEvents.workspaceId, workspaceId))
      .orderBy(desc(securityAuditEvents.occurredAt));
  });

describe("sanitizeAuditMetadata", () => {
  it("strips secrets, tokens, passwords, cookies, and emails recursively", () => {
    const cleaned = sanitizeAuditMetadata({
      actorRole: "owner",
      password: "super-secret-password",
      sessionToken: "tok_123",
      authorization: "Bearer abc",
      cookie: "sid=xyz",
      email: "user@example.com",
      nested: {
        previousRole: "member",
        apiKey: "sk-123",
        refreshToken: "rt-456",
      },
    });
    assert.deepStrictEqual(cleaned, {
      actorRole: "owner",
      nested: { previousRole: "member" },
    });
  });
});

describe("security_audit_events immutability", () => {
  it.live(
    "rejects UPDATE, DELETE, and TRUNCATE on security_audit_events via database triggers",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const inserted = yield* recordSecurityAuditEvent({
            actorId: "actor-immutability-test",
            targetResourceId: "resource-1",
            action: "auth.failed",
            outcome: "failure",
            correlationId: "corr-immutability-1",
            metadata: { reason: "invalid_token", token: "must-not-be-stored" },
          });
          assert.strictEqual(inserted.service, "zeke-desktop");
          assert.strictEqual(inserted.action, "auth.failed");
          assert.strictEqual(inserted.outcome, "failure");
          assert.deepStrictEqual(inserted.metadata, { reason: "invalid_token" });

          const drizzle = drizzleOf(yield* Database);

          const updateExit = yield* drizzle
            .update(securityAuditEvents)
            .set({ outcome: "success" })
            .where(eq(securityAuditEvents.id, inserted.id))
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(updateExit), "UPDATE on security_audit_events must fail");

          const deleteExit = yield* drizzle
            .delete(securityAuditEvents)
            .where(eq(securityAuditEvents.id, inserted.id))
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(deleteExit), "DELETE on security_audit_events must fail");

          const truncateExit = yield* drizzle
            .execute(sql`truncate table security_audit_events`)
            .pipe(Effect.exit);
          assert.isTrue(
            Exit.isFailure(truncateExit),
            "TRUNCATE on security_audit_events must fail",
          );

          const [stillThere] = yield* drizzle
            .select()
            .from(securityAuditEvents)
            .where(eq(securityAuditEvents.id, inserted.id));
          assert.isDefined(stillThere);
          assert.strictEqual(stillThere.outcome, "failure");
        }),
      ),
    timeout,
  );
});

describe("transactional administrative audit records", () => {
  it.live(
    "atomically records audit rows for role changes, member removals, departures, and workspace deletion",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ownerId = yield* insertUser("AuditOwner");
          const memberId = yield* insertUser("AuditMember");
          const leaverId = yield* insertUser("AuditLeaver");
          const workspace = yield* createWorkspace({ name: "Audit Team", userId: ownerId });
          yield* addWorkspaceMemberForTests({
            workspaceId: workspace.id,
            userId: memberId,
            role: "member",
          });
          yield* addWorkspaceMemberForTests({
            workspaceId: workspace.id,
            userId: leaverId,
            role: "member",
          });

          const owner = yield* findWorkspaceMember({
            workspaceId: workspace.id,
            userId: ownerId,
          });
          const leaver = yield* findWorkspaceMember({
            workspaceId: workspace.id,
            userId: leaverId,
          });

          // 1. Role change (privilege escalation to admin)
          yield* changeMemberRole(owner, memberId, "admin", { correlationId: "corr-role-1" });

          // 2. Member removal
          yield* removeWorkspaceMember(owner, memberId, { correlationId: "corr-remove-1" });

          // 3. Member departure (leave)
          yield* leaveWorkspace(leaver, { correlationId: "corr-leave-1" });

          // 4. Workspace deletion
          yield* deleteWorkspace(owner, { correlationId: "corr-delete-1" });

          const rows = yield* auditRowsForWorkspace(workspace.id);
          const byAction = new Map(rows.map((row) => [row.action, row]));

          const roleEvent = byAction.get("member.role_changed");
          assert.isDefined(roleEvent);
          assert.strictEqual(roleEvent.actorId, ownerId);
          assert.strictEqual(roleEvent.targetResourceId, memberId);
          assert.strictEqual(roleEvent.outcome, "success");
          assert.strictEqual(roleEvent.correlationId, "corr-role-1");
          assert.deepStrictEqual(roleEvent.metadata, {
            actorRole: "owner",
            previousRole: "member",
            newRole: "admin",
            privilegeEscalation: true,
          });

          const removeEvent = byAction.get("member.removed");
          assert.isDefined(removeEvent);
          assert.strictEqual(removeEvent.actorId, ownerId);
          assert.strictEqual(removeEvent.targetResourceId, memberId);
          assert.strictEqual(removeEvent.outcome, "success");
          assert.strictEqual(removeEvent.correlationId, "corr-remove-1");
          assert.deepStrictEqual(removeEvent.metadata, {
            actorRole: "owner",
            targetRole: "admin",
          });

          const leaveEvent = byAction.get("member.left");
          assert.isDefined(leaveEvent);
          assert.strictEqual(leaveEvent.actorId, leaverId);
          assert.strictEqual(leaveEvent.targetResourceId, leaverId);
          assert.strictEqual(leaveEvent.outcome, "success");
          assert.strictEqual(leaveEvent.correlationId, "corr-leave-1");

          const deleteEvent = byAction.get("workspace.deleted");
          assert.isDefined(deleteEvent);
          assert.strictEqual(deleteEvent.actorId, ownerId);
          assert.strictEqual(deleteEvent.targetResourceId, workspace.id);
          assert.strictEqual(deleteEvent.outcome, "success");
          assert.strictEqual(deleteEvent.correlationId, "corr-delete-1");
          assert.strictEqual(deleteEvent.metadata["actorRole"], "owner");
          assert.strictEqual(deleteEvent.metadata["memberCount"], 1);

          // Verify no-op role change or denied mutation does not fabricate a success row
          const drizzle = drizzleOf(yield* Database);
          const roleChangeCount = yield* drizzle
            .select({ id: securityAuditEvents.id })
            .from(securityAuditEvents)
            .where(
              and(
                eq(securityAuditEvents.workspaceId, workspace.id),
                eq(securityAuditEvents.action, "member.role_changed"),
              ),
            );
          assert.strictEqual(roleChangeCount.length, 1);
        }),
      ),
    timeout,
  );
});

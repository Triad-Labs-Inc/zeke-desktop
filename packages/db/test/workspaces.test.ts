import { assert, describe, it } from "@effect/vitest";
import { and, eq, sql } from "drizzle-orm";
import { Cause, Effect, Exit } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  createWorkspace,
  Database,
  DatabaseError,
  deleteWorkspace,
  findChannelAccess,
  findWorkspaceMember,
  listWorkspacesOf,
  NotAWorkspaceMember,
  renameWorkspace,
  sendMessage,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import {
  channels,
  customEmoji,
  customEmojiNames,
  messageFiles,
  messages,
  slackAccounts,
  slackEmojiImportItems,
  slackEmojiImports,
  slackOAuthAttempts,
  slackTokensToRevoke,
  slackWorkspaces,
  users,
  workspaceInvites,
  workspaceMembers,
  workspaces,
} from "../src/schema.ts";
import { addWorkspaceMemberForTests, testDatabaseUrl } from "../src/testing.ts";
import { atDatabase, atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * These tests use the test database of the real local Postgres, so they fail
 * when it is down. Start it first: `pnpm db:up`. They run
 * on the real clock (`it.live`) and delete the users and workspaces they
 * create.
 */

/** The stored name of a workspace, read straight from the table. */
const storedName = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    return rows[0]?.name;
  });

/** When a workspace was last updated, read straight from the table. */
const storedUpdatedAt = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ updatedAt: workspaces.updatedAt })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    return rows[0]?.updatedAt;
  });

describe("createWorkspace", () => {
  it.live(
    "writes the workspace and the creator's owner row",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const created = yield* createWorkspace({ name: "Analytical Engines", userId: ada });
          assert.strictEqual(created.name, "Analytical Engines");
          assert.strictEqual(created.role, "owner");

          const drizzle = drizzleOf(yield* Database);
          const workspaceRows = yield* drizzle
            .select()
            .from(workspaces)
            .where(eq(workspaces.id, created.id));
          assert.strictEqual(workspaceRows.length, 1);
          assert.strictEqual(workspaceRows[0]?.createdBy, ada);

          const memberRows = yield* drizzle
            .select()
            .from(workspaceMembers)
            .where(eq(workspaceMembers.workspaceId, created.id));
          assert.deepStrictEqual(
            memberRows.map((row) => ({ userId: row.userId, role: row.role })),
            [{ userId: ada, role: "owner" }],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "writes neither row when the member insert fails",
    () =>
      Effect.gen(function* () {
        // To fail the second insert after the first one succeeded, the
        // operation runs with a search path that finds `workspaces` in a
        // throwaway schema, a copy without foreign keys, and
        // `workspace_members` in the real one. The new workspace then exists
        // only in the copy, so the member row's foreign key to the real
        // `workspaces` fails.
        const schema = `zeke_test_${crypto.randomUUID().replaceAll("-", "")}`;
        yield* atLocalDatabase(
          Effect.gen(function* () {
            const drizzle = drizzleOf(yield* Database);
            yield* drizzle.execute(`create schema ${schema}`);
            yield* drizzle.execute(
              `create table ${schema}.workspaces (like public.workspaces including defaults)`,
            );
          }),
        );

        const searchPath = `-c search_path=${schema},public`;
        const splitUrl = `${testDatabaseUrl}&options=${encodeURIComponent(searchPath)}`;
        const name = `Rolled back ${crypto.randomUUID()}`;

        const result = yield* atDatabase(
          splitUrl,
          Effect.gen(function* () {
            const ada = yield* insertUser("Ada");
            const error = yield* Effect.flip(createWorkspace({ name, userId: ada }));
            const drizzle = drizzleOf(yield* Database);
            // Unqualified, so this reads the copy the first insert wrote to.
            const left = yield* drizzle.select().from(workspaces).where(eq(workspaces.name, name));
            yield* drizzle.delete(users).where(eq(users.id, ada));
            return { error, left };
          }),
        ).pipe(
          Effect.ensuring(
            atLocalDatabase(
              Effect.gen(function* () {
                const drizzle = drizzleOf(yield* Database);
                yield* drizzle.execute(`drop schema ${schema} cascade`);
              }),
            ).pipe(Effect.orDie),
          ),
        );

        assert.instanceOf(result.error, DatabaseError);
        assert.strictEqual(result.error.reason, "query");
        // The second insert ran and failed, so the first one had succeeded.
        assert.include(
          Cause.pretty(Cause.fail(result.error)),
          "workspace_members_workspace_id_workspaces_id_fkey",
        );
        // And the first insert's row was rolled back with it.
        assert.strictEqual(result.left.length, 0);
      }),
    timeout,
  );
});

describe("listWorkspacesOf", () => {
  it.live(
    "returns only the person's own workspaces, with their role, oldest first",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const first = yield* createWorkspace({ name: "First", userId: ada });
          const second = yield* createWorkspace({ name: "Second", userId: ada });
          const graces = yield* createWorkspace({ name: "Grace's", userId: grace });
          yield* addWorkspaceMemberForTests({ workspaceId: graces.id, userId: ada, role: "guest" });

          assert.deepStrictEqual(yield* listWorkspacesOf(ada), [
            {
              id: first.id,
              name: "First",
              role: "owner",
              linkPreviews: true,
              messageRetention: "forever",
              publicDocLinksEnabled: true,
              iconVersion: null,
            },
            {
              id: second.id,
              name: "Second",
              role: "owner",
              linkPreviews: true,
              messageRetention: "forever",
              publicDocLinksEnabled: true,
              iconVersion: null,
            },
            {
              id: graces.id,
              name: "Grace's",
              role: "guest",
              linkPreviews: true,
              messageRetention: "forever",
              publicDocLinksEnabled: true,
              iconVersion: null,
            },
          ]);
          assert.deepStrictEqual(yield* listWorkspacesOf(grace), [
            {
              id: graces.id,
              name: "Grace's",
              role: "owner",
              linkPreviews: true,
              messageRetention: "forever",
              publicDocLinksEnabled: true,
              iconVersion: null,
            },
          ]);
        }),
      ),
    timeout,
  );
});

describe("findWorkspaceMember", () => {
  it.live(
    "returns the member with their role",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const created = yield* createWorkspace({ name: "Engines", userId: ada });
          const member = yield* findWorkspaceMember({ workspaceId: created.id, userId: ada });
          assert.strictEqual(member.workspaceId, created.id);
          assert.strictEqual(member.userId, ada);
          assert.strictEqual(member.role, "owner");
        }),
      ),
    timeout,
  );

  it.live(
    "fails the same way for a non-member, a workspace that does not exist and a malformed id",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const adas = yield* createWorkspace({ name: "Ada's", userId: ada });

          const errors = [
            yield* Effect.flip(findWorkspaceMember({ workspaceId: adas.id, userId: grace })),
            yield* Effect.flip(
              findWorkspaceMember({ workspaceId: crypto.randomUUID(), userId: grace }),
            ),
            yield* Effect.flip(findWorkspaceMember({ workspaceId: "not-a-uuid", userId: grace })),
          ];
          for (const error of errors) {
            assert.instanceOf(error, NotAWorkspaceMember);
            // The error holds only its tag, so nothing in it tells the cases apart.
            assert.deepStrictEqual(Object.keys(error), ["_tag"]);
          }
        }),
      ),
    timeout,
  );
});

describe("a guest's end date", () => {
  it.live(
    "makes findWorkspaceMember and listWorkspacesOf treat an expired guest as not a member",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const linus = yield* insertUser("Linus");
          const created = yield* createWorkspace({ name: "Engines", userId: ada });
          const past = new Date(Date.now() - 60_000);
          const future = new Date(Date.now() + 60 * 60_000);
          yield* addWorkspaceMemberForTests({
            workspaceId: created.id,
            userId: grace,
            role: "guest",
            accessEndsAt: past,
          });
          yield* addWorkspaceMemberForTests({
            workspaceId: created.id,
            userId: linus,
            role: "guest",
            accessEndsAt: future,
          });

          const error = yield* Effect.flip(
            findWorkspaceMember({ workspaceId: created.id, userId: grace }),
          );
          assert.instanceOf(error, NotAWorkspaceMember);
          assert.deepStrictEqual(yield* listWorkspacesOf(grace), []);

          // An end date still ahead changes nothing yet.
          const member = yield* findWorkspaceMember({ workspaceId: created.id, userId: linus });
          assert.strictEqual(member.role, "guest");
          assert.deepStrictEqual(yield* listWorkspacesOf(linus), [
            {
              id: created.id,
              name: "Engines",
              role: "guest",
              linkPreviews: true,
              messageRetention: "forever",
              publicDocLinksEnabled: true,
              iconVersion: null,
            },
          ]);
        }),
      ),
    timeout,
  );
});

describe("renameWorkspace", () => {
  it.live(
    "renames for the owner, and moves updated_at forward",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const created = yield* createWorkspace({ name: "Old", userId: ada });
          const before = yield* storedUpdatedAt(created.id);
          // `created_at` and `updated_at` have microseconds; the rename's
          // stamp has milliseconds. Let at least one pass.
          yield* Effect.sleep("10 millis");
          const member = yield* findWorkspaceMember({ workspaceId: created.id, userId: ada });
          const renamed = yield* renameWorkspace(member, "New");
          assert.deepStrictEqual(renamed, {
            id: created.id,
            name: "New",
            role: "owner",
            linkPreviews: true,
            messageRetention: "forever",
            publicDocLinksEnabled: true,
            iconVersion: null,
          });
          assert.strictEqual(yield* storedName(created.id), "New");
          const after = yield* storedUpdatedAt(created.id);
          assert.isAbove(after?.getTime() ?? 0, before?.getTime() ?? Number.POSITIVE_INFINITY);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an admin, a member and a guest, and leaves the name",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const created = yield* createWorkspace({ name: "Kept", userId: ada });
          const others: Array<string> = [];
          for (const role of ["admin", "member", "guest"] as const) {
            const other = yield* insertUser(role);
            others.push(other);
            yield* addWorkspaceMemberForTests({ workspaceId: created.id, userId: other, role });
            const member = yield* findWorkspaceMember({ workspaceId: created.id, userId: other });
            assert.strictEqual(member.role, role);
            const error = yield* Effect.flip(renameWorkspace(member, "Taken over"));
            assert.instanceOf(error, WorkspaceRoleNotAllowed);
          }
          assert.strictEqual(yield* storedName(created.id), "Kept");
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an owner whose row was removed after the check",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const created = yield* createWorkspace({ name: "Kept", userId: ada });
          const member = yield* findWorkspaceMember({ workspaceId: created.id, userId: ada });
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .delete(workspaceMembers)
            .where(
              and(eq(workspaceMembers.workspaceId, created.id), eq(workspaceMembers.userId, ada)),
            );
          const error = yield* Effect.flip(renameWorkspace(member, "Too late"));
          assert.instanceOf(error, NotAWorkspaceMember);
          assert.strictEqual(yield* storedName(created.id), "Kept");
        }),
      ),
    timeout,
  );
});

describe("deleteWorkspace", () => {
  it.live(
    "deletes for an owner or admin, detaches files and emoji for sweep, queues all Slack tokens, and leaves sibling workspaces intact",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const linus = yield* insertUser("Linus");
          const drizzle = drizzleOf(yield* Database);

          // A sibling workspace that must remain completely untouched.
          const sibling = yield* createWorkspace({ name: "Sibling", userId: ada });
          const [siblingGeneral] = yield* drizzle
            .select({ id: channels.id })
            .from(channels)
            .where(and(eq(channels.workspaceId, sibling.id), eq(channels.name, "general")));
          assert.isDefined(siblingGeneral);
          const [siblingFile] = yield* drizzle
            .insert(messageFiles)
            .values({
              workspaceId: sibling.id,
              channelId: siblingGeneral.id,
              uploaderUserId: ada,
              name: "keep.pdf",
              size: 256,
              status: "ready",
            })
            .returning({ id: messageFiles.id });
          const [siblingEmoji] = yield* drizzle
            .insert(customEmoji)
            .values({
              workspaceId: sibling.id,
              addedByUserId: ada,
              source: "zeke",
              kind: "png",
              size: 100,
              width: 32,
              height: 32,
              animated: false,
              status: "ready",
            })
            .returning({ id: customEmoji.id });
          assert.isDefined(siblingFile);
          assert.isDefined(siblingEmoji);
          yield* drizzle.insert(customEmojiNames).values({
            workspaceId: sibling.id,
            name: "keep",
            emojiId: siblingEmoji.id,
            alias: false,
          });
          const siblingTeamId = `TS${crypto.randomUUID().replaceAll("-", "").slice(0, 9).toUpperCase()}`;
          const siblingNow = new Date();
          yield* drizzle.insert(slackWorkspaces).values({
            workspaceId: sibling.id,
            slackTeamId: siblingTeamId,
            slackTeamName: "Sibling Slack",
            status: "connected",
            connectedBy: ada,
            connectedAt: siblingNow,
          });
          yield* drizzle.insert(slackAccounts).values({
            workspaceId: sibling.id,
            userId: ada,
            slackTeamId: siblingTeamId,
            slackUserId: "USIBLING1",
            status: "connected",
            connectedAt: siblingNow,
            scopes: "channels:read",
            tokenCiphertext: new Uint8Array([1, 2, 3]),
            tokenIv: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
            tokenKeyVersion: 1,
          });

          const createdIds: Array<string> = [sibling.id];

          yield* Effect.gen(function* () {
            for (const actorRole of ["owner", "admin"] as const) {
              const created = yield* createWorkspace({ name: `Team ${actorRole}`, userId: ada });
              createdIds.push(created.id);
              yield* addWorkspaceMemberForTests({
                workspaceId: created.id,
                userId: grace,
                role: "admin",
              });
              yield* addWorkspaceMemberForTests({
                workspaceId: created.id,
                userId: linus,
                role: "member",
              });

              // Seed an invite row so Step 1 (workspace_invites lock) exercises non-empty rows.
              yield* drizzle.insert(workspaceInvites).values({
                workspaceId: created.id,
                createdBy: ada,
                role: "member",
                codeHash: crypto.randomUUID(),
                expiresAt: new Date(Date.now() + 60 * 60_000),
              });

              // Seed a message with an attached file, an unsent file, a custom emoji + Slack emoji import, and Slack tokens.
              const [general] = yield* drizzle
                .select({ id: channels.id })
                .from(channels)
                .where(and(eq(channels.workspaceId, created.id), eq(channels.name, "general")));
              assert.isDefined(general);
              const ownerMember = yield* findWorkspaceMember({
                workspaceId: created.id,
                userId: ada,
              });
              const generalAccess = yield* findChannelAccess(ownerMember, general.id);
              const sent = yield* sendMessage(generalAccess, {
                text: "Hello",
                clientMessageId: crypto.randomUUID(),
                reply: null,
              });
              // Also simulate a deleted message that still has file_count > 0
              // (matching markFilesOfDeletedRemoving's target set) so Step 6's
              // message lock path is exercised with real rows.
              const deletedMsg = yield* sendMessage(generalAccess, {
                text: "Deleted with file",
                clientMessageId: crypto.randomUUID(),
                reply: null,
              });
              yield* drizzle
                .update(messages)
                .set({ deletedAt: new Date(), fileCount: 1 })
                .where(eq(messages.id, deletedMsg.message.id));
              const [attachedFile] = yield* drizzle
                .insert(messageFiles)
                .values({
                  workspaceId: created.id,
                  channelId: general.id,
                  uploaderUserId: ada,
                  name: "report.pdf",
                  size: 1024,
                  status: "ready",
                  messageId: sent.message.id,
                  position: 0,
                  attachedAt: new Date(),
                })
                .returning({ id: messageFiles.id });
              const [deletedMsgFile] = yield* drizzle
                .insert(messageFiles)
                .values({
                  workspaceId: created.id,
                  channelId: general.id,
                  uploaderUserId: ada,
                  name: "deleted-msg.pdf",
                  size: 256,
                  status: "ready",
                  messageId: deletedMsg.message.id,
                  position: 0,
                  attachedAt: new Date(),
                })
                .returning({ id: messageFiles.id });
              const [unsentFile] = yield* drizzle
                .insert(messageFiles)
                .values({
                  workspaceId: created.id,
                  channelId: general.id,
                  uploaderUserId: ada,
                  name: "draft.png",
                  size: 512,
                  kind: "png",
                  width: 10,
                  height: 10,
                  status: "uploading",
                })
                .returning({ id: messageFiles.id });
              assert.isDefined(attachedFile);
              assert.isDefined(deletedMsgFile);
              assert.isDefined(unsentFile);

              const [emoji] = yield* drizzle
                .insert(customEmoji)
                .values({
                  workspaceId: created.id,
                  addedByUserId: ada,
                  source: "zeke",
                  kind: "png",
                  size: 100,
                  width: 32,
                  height: 32,
                  animated: false,
                  status: "ready",
                })
                .returning({ id: customEmoji.id });
              assert.isDefined(emoji);
              yield* drizzle.insert(customEmojiNames).values({
                workspaceId: created.id,
                name: "party",
                emojiId: emoji.id,
                alias: false,
              });
              const [emojiImport] = yield* drizzle
                .insert(slackEmojiImports)
                .values({
                  workspaceId: created.id,
                  startedByUserId: ada,
                  state: "running",
                  total: 1,
                })
                .returning({ id: slackEmojiImports.id });
              assert.isDefined(emojiImport);
              yield* drizzle.insert(slackEmojiImportItems).values({
                importId: emojiImport.id,
                name: "parrot",
                aliases: [],
                url: "https://emoji.slack-edge.example.invalid/parrot.png",
                emojiId: emoji.id,
              });

              const slackTeamId = `T${crypto.randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase()}`;
              const now = new Date();
              const finishExpiresAt = new Date(now.getTime() + 10 * 60_000);
              yield* drizzle.insert(slackWorkspaces).values({
                workspaceId: created.id,
                slackTeamId,
                slackTeamName: "Slack Team",
                status: "connected",
                connectedBy: ada,
                connectedAt: now,
                botState: "ready",
                botUserId: "UBOT00001",
                botId: "B0000BOT1",
                appId: "A0000APP1",
                botScopes: "chat:write",
                botApprovedBy: ada,
                botApprovedAt: now,
                botTokenCiphertext: new Uint8Array([1, 2, 3]),
                botTokenIv: new Uint8Array([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]),
                botTokenKeyVersion: 1,
              });
              yield* drizzle.insert(slackAccounts).values({
                workspaceId: created.id,
                userId: ada,
                slackTeamId,
                slackUserId: "UADA00001",
                status: "connected",
                connectedAt: now,
                scopes: "channels:read",
                tokenCiphertext: new Uint8Array([7, 8, 9]),
                tokenIv: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
                tokenKeyVersion: 1,
              });
              // Holding attempt (user token), bot-only attempt (no user token), and in-flight attempt (no tokens yet).
              yield* drizzle.insert(slackOAuthAttempts).values([
                {
                  workspaceId: created.id,
                  userId: grace,
                  purpose: "own",
                  desktopBuild: "development",
                  stateHash: crypto.randomUUID(),
                  stateUsedAt: now,
                  finishCodeHash: crypto.randomUUID(),
                  finishExpiresAt,
                  slackTeamId,
                  slackTeamName: "Slack Team",
                  slackUserId: "UGRACE001",
                  scopes: "channels:read",
                  tokenCiphertext: new Uint8Array([10, 11, 12]),
                  tokenIv: new Uint8Array([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]),
                  tokenKeyVersion: 1,
                },
                {
                  workspaceId: created.id,
                  userId: ada,
                  purpose: "workspace",
                  desktopBuild: "development",
                  stateHash: crypto.randomUUID(),
                  stateUsedAt: now,
                  finishCodeHash: crypto.randomUUID(),
                  finishExpiresAt,
                  finishedAt: now,
                  slackTeamId,
                  slackTeamName: "Slack Team",
                  slackUserId: "UADA00001",
                  scopes: "channels:read",
                  botTokenCiphertext: new Uint8Array([13, 14, 15]),
                  botTokenIv: new Uint8Array([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]),
                  botTokenKeyVersion: 1,
                  botUserId: "UBOT00002",
                  botId: "B0000BOT2",
                  appId: "A0000APP2",
                  botScopes: "chat:write",
                },
                {
                  workspaceId: created.id,
                  userId: linus,
                  purpose: "own",
                  desktopBuild: "development",
                  stateHash: crypto.randomUUID(),
                  stateUsedAt: now,
                },
              ]);

              const actingUser = actorRole === "owner" ? ada : grace;
              const actorMember = yield* findWorkspaceMember({
                workspaceId: created.id,
                userId: actingUser,
              });
              const deleted = yield* deleteWorkspace(actorMember);
              assert.deepStrictEqual(
                deleted.memberUserIds.toSorted(),
                [ada, grace, linus].toSorted(),
              );
              // Account user token + workspace bot token + holding attempt user token + bot-only attempt bot token = 4.
              assert.strictEqual(deleted.revokedSlackTokens.length, 4);

              // Workspace row and cascaded rows are gone; sibling remains.
              assert.isUndefined(yield* storedName(created.id));
              assert.deepStrictEqual(
                (yield* listWorkspacesOf(ada)).map((ws) => ws.id),
                [sibling.id],
              );

              // Files are detached (messageId, position, attachedAt all null) and marked removing for sweep.
              const filesAfter = yield* drizzle
                .select({
                  id: messageFiles.id,
                  status: messageFiles.status,
                  messageId: messageFiles.messageId,
                  position: messageFiles.position,
                  attachedAt: messageFiles.attachedAt,
                  removingAt: messageFiles.removingAt,
                })
                .from(messageFiles)
                .where(eq(messageFiles.workspaceId, created.id));
              assert.strictEqual(filesAfter.length, 3);
              for (const row of filesAfter) {
                assert.strictEqual(row.status, "removing");
                assert.isNull(row.messageId);
                assert.isNull(row.position);
                assert.isNull(row.attachedAt);
                assert.isNotNull(row.removingAt);
              }

              // Emoji names & imports are gone and custom_emoji is marked removing for sweep.
              const emojiNamesAfter = yield* drizzle
                .select({ name: customEmojiNames.name })
                .from(customEmojiNames)
                .where(eq(customEmojiNames.workspaceId, created.id));
              assert.deepStrictEqual(emojiNamesAfter, []);
              const emojiImportsAfter = yield* drizzle
                .select({ id: slackEmojiImports.id })
                .from(slackEmojiImports)
                .where(eq(slackEmojiImports.workspaceId, created.id));
              assert.deepStrictEqual(emojiImportsAfter, []);
              const emojiAfter = yield* drizzle
                .select({ status: customEmoji.status, removingAt: customEmoji.removingAt })
                .from(customEmoji)
                .where(eq(customEmoji.workspaceId, created.id));
              assert.strictEqual(emojiAfter.length, 1);
              assert.strictEqual(emojiAfter[0]?.status, "removing");
              assert.isNotNull(emojiAfter[0]?.removingAt);

              // All Slack attempts were deleted and all 4 tokens survived in slack_tokens_to_revoke.
              const attemptsAfter = yield* drizzle
                .select({ id: slackOAuthAttempts.id })
                .from(slackOAuthAttempts)
                .where(eq(slackOAuthAttempts.workspaceId, created.id));
              assert.deepStrictEqual(attemptsAfter, []);
              const queued = yield* drizzle
                .select({ kind: slackTokensToRevoke.kind })
                .from(slackTokensToRevoke)
                .where(eq(slackTokensToRevoke.workspaceId, created.id));
              assert.deepStrictEqual(queued.map((row) => row.kind).toSorted(), [
                "bot",
                "bot",
                "user",
                "user",
              ]);

              // Sibling workspace's files, emoji, and Slack tokens were untouched.
              const siblingFilesAfter = yield* drizzle
                .select({ status: messageFiles.status })
                .from(messageFiles)
                .where(eq(messageFiles.workspaceId, sibling.id));
              assert.deepStrictEqual(siblingFilesAfter, [{ status: "ready" }]);
              const siblingEmojiAfter = yield* drizzle
                .select({ status: customEmoji.status })
                .from(customEmoji)
                .where(eq(customEmoji.workspaceId, sibling.id));
              assert.deepStrictEqual(siblingEmojiAfter, [{ status: "ready" }]);
              const siblingSlackAfter = yield* drizzle
                .select({ status: slackAccounts.status })
                .from(slackAccounts)
                .where(eq(slackAccounts.workspaceId, sibling.id));
              assert.deepStrictEqual(siblingSlackAfter, [{ status: "connected" }]);
            }
          }).pipe(
            Effect.ensuring(
              Effect.forEach(
                createdIds,
                (workspaceId) =>
                  Effect.gen(function* () {
                    yield* drizzle
                      .delete(messageFiles)
                      .where(eq(messageFiles.workspaceId, workspaceId));
                    yield* drizzle
                      .delete(customEmoji)
                      .where(eq(customEmoji.workspaceId, workspaceId));
                    yield* drizzle
                      .delete(slackTokensToRevoke)
                      .where(eq(slackTokensToRevoke.workspaceId, workspaceId));
                  }),
                { discard: true },
              ).pipe(Effect.orDie),
            ),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a member, a guest, or a removed actor, leaving the workspace intact",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const created = yield* createWorkspace({ name: "Protected", userId: ada });
          for (const role of ["member", "guest"] as const) {
            const other = yield* insertUser(role);
            yield* addWorkspaceMemberForTests({ workspaceId: created.id, userId: other, role });
            const member = yield* findWorkspaceMember({ workspaceId: created.id, userId: other });
            const error = yield* Effect.flip(deleteWorkspace(member));
            assert.instanceOf(error, WorkspaceRoleNotAllowed);
          }
          assert.strictEqual(yield* storedName(created.id), "Protected");

          const owner = yield* findWorkspaceMember({ workspaceId: created.id, userId: ada });
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .delete(workspaceMembers)
            .where(
              and(eq(workspaceMembers.workspaceId, created.id), eq(workspaceMembers.userId, ada)),
            );
          const goneError = yield* Effect.flip(deleteWorkspace(owner));
          assert.instanceOf(goneError, NotAWorkspaceMember);
          assert.strictEqual(yield* storedName(created.id), "Protected");
        }),
      ),
    timeout,
  );
});

describe("the workspace tables", () => {
  it.live(
    "refuse a role outside the four",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const created = yield* createWorkspace({ name: "Roles", userId: ada });
          // The column's TypeScript type allows only the four roles, so this
          // insert is plain SQL.
          const drizzle = drizzleOf(yield* Database);
          const exit = yield* Effect.exit(
            drizzle.execute(
              sql`insert into workspace_members (workspace_id, user_id, role) values (${created.id}, ${grace}, 'superuser')`,
            ),
          );
          assert.isTrue(Exit.isFailure(exit));
        }),
      ),
    timeout,
  );

  it.live(
    "refuse a second row for the same person in the same workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const created = yield* createWorkspace({ name: "Once", userId: ada });
          const exit = yield* Effect.exit(
            addWorkspaceMemberForTests({ workspaceId: created.id, userId: ada, role: "member" }),
          );
          assert.isTrue(Exit.isFailure(exit));
        }),
      ),
    timeout,
  );

  it.live(
    "refuse a second owner in the same workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const created = yield* createWorkspace({ name: "One owner", userId: ada });
          const exit = yield* Effect.exit(
            addWorkspaceMemberForTests({ workspaceId: created.id, userId: grace, role: "owner" }),
          );
          assert.isTrue(Exit.isFailure(exit));
          assert.include(String(exit), "workspace_members_one_owner_idx");
          // Owners of different workspaces are fine.
          yield* createWorkspace({ name: "Grace's own", userId: grace });
        }),
      ),
    timeout,
  );

  it.live(
    "refuse an end date on anyone but a guest",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const created = yield* createWorkspace({ name: "Dates", userId: ada });
          const exit = yield* Effect.exit(
            addWorkspaceMemberForTests({
              workspaceId: created.id,
              userId: grace,
              role: "member",
              accessEndsAt: new Date(Date.now() + 60_000),
            }),
          );
          assert.isTrue(Exit.isFailure(exit));
          assert.include(String(exit), "workspace_members_access_ends_at_check");
        }),
      ),
    timeout,
  );

  it.live(
    "keep a workspace when the user who created it is deleted",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const created = yield* createWorkspace({ name: "Team", userId: ada });
          yield* addWorkspaceMemberForTests({
            workspaceId: created.id,
            userId: grace,
            role: "admin",
          });

          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.delete(users).where(eq(users.id, ada));

          const rows = yield* drizzle
            .select({ createdBy: workspaces.createdBy })
            .from(workspaces)
            .where(eq(workspaces.id, created.id));
          assert.deepStrictEqual(rows, [{ createdBy: null }]);
          assert.deepStrictEqual(yield* listWorkspacesOf(grace), [
            {
              id: created.id,
              name: "Team",
              role: "admin",
              linkPreviews: true,
              messageRetention: "forever",
              publicDocLinksEnabled: true,
              iconVersion: null,
            },
          ]);
        }),
      ),
    timeout,
  );
});

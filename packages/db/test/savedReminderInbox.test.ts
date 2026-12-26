import { assert, describe, it } from "@effect/vitest";
import type { InboxFilter } from "@zeke/shared/inboxFilters";
import { personToken } from "@zeke/shared/mentionTokens";
import { sql, type SQL } from "drizzle-orm";
import { Deferred, Effect, Fiber } from "effect";
import { Database, drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import { inboxStatement } from "../src/inbox.ts";
import {
  addChannelMember,
  claimDueSavedReminders,
  countInboxUnread,
  createChannel,
  createDoc,
  createWorkspace,
  deleteMessage,
  findChannelAccess,
  findDocAccess,
  findWorkspaceMember,
  type InboxCursor,
  type InboxItemDetails,
  InboxItemNotFound,
  listChannelsOf,
  listWorkspaceInbox,
  markAllInboxRead,
  markInboxItemRead,
  postDocCard,
  removeChannelMember,
  saveMessage,
  type SavedItemPatch,
  sendMessage,
  setChannelNotify,
  unsaveMessage,
  updateSavedItem,
} from "../src/index.ts";
import type { WorkspaceRole } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  endGuestAccessForTests,
  insertMessagesForTests,
  makeSavedRemindersDueForTests,
} from "../src/testing.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  decodeExplained,
  insertUser,
  planNodes,
  planTestTimeout,
  rowsVisited,
  timeout,
} from "./testDatabase.ts";

/**
 * Saved reminders in the Inbox against the real local Postgres: what
 * brings one in and takes it out, unread again each time it fires, only
 * for its owner and only in reach (in the list and in the count), left out
 * unless asked for, and the pages.
 */

const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000);

const execute = (statement: SQL) =>
  Effect.gen(function* () {
    yield* drizzleOf(yield* Database)
      .execute(statement)
      .pipe(Effect.mapError(toDatabaseError));
  });

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole = "member") =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const ada = yield* add("Ada");
  const linus = yield* add("Linus");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const send = (userId: string, channelId: string, text: string) =>
    Effect.map(
      Effect.flatMap(accessOf(userId, channelId), (access) =>
        sendMessage(access, { clientMessageId: crypto.randomUUID(), text, reply: null }),
      ),
      (sent) => sent.message.id,
    );
  /** Saves the message with a reminder, whose time then comes, and runs the sweep's claim. */
  const saveAndFire = (userId: string, channelId: string, messageId: string) =>
    Effect.gen(function* () {
      const saved = yield* saveMessage(yield* accessOf(userId, channelId), messageId, {
        remindAt: inAnHour(),
      });
      yield* fire(saved.id);
      return saved.id;
    });
  const fire = (savedItemId: string) =>
    Effect.andThen(
      makeSavedRemindersDueForTests([savedItemId]),
      claimDueSavedReminders(50, { onlyWorkspaceIds: [workspace.id] }),
    );
  const update = (userId: string, savedItemId: string, patch: SavedItemPatch) =>
    Effect.flatMap(memberOf(userId), (member) => updateSavedItem(member, savedItemId, patch));
  const inbox = (
    userId: string,
    input: {
      readonly filter?: InboxFilter;
      readonly unreadsOnly?: boolean;
      readonly includeSavedReminders?: boolean;
      readonly limit?: number;
      readonly before?: InboxCursor;
    } = {},
  ) =>
    Effect.flatMap(memberOf(userId), (member) =>
      listWorkspaceInbox(member, {
        filter: input.filter ?? "all",
        unreadsOnly: input.unreadsOnly ?? false,
        includeDocs: true,
        includePublicDocLinks: true,
        includeSavedReminders: input.includeSavedReminders ?? true,
        docKinds: ["doc"],
        limit: input.limit ?? 100,
        before: input.before,
      }),
    );
  /** The Inbox's keys, each unread one with a "*", and its count by the page and on its own. */
  const shown = (userId: string) =>
    Effect.gen(function* () {
      const page = yield* inbox(userId);
      const counted = yield* countInboxUnread(yield* memberOf(userId), {
        includeDocs: true,
        includePublicDocLinks: true,
        includeSavedReminders: true,
        docKinds: ["doc"],
      });
      assert.strictEqual(counted, page.unreadCount);
      return {
        keys: page.items.map((item) => `${item.itemKey}${item.isUnread ? "*" : ""}`),
        unread: counted,
      };
    });
  const markRead = (userId: string, channelId: string, messageId: string, remindedAt?: Date) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      markInboxItemRead(access, { kind: "saved_reminder", messageId, remindedAt }),
    );
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  return {
    workspaceId: workspace.id,
    owner,
    ada,
    linus,
    generalId,
    add,
    memberOf,
    accessOf,
    send,
    saveAndFire,
    fire,
    update,
    inbox,
    shown,
    markRead,
  };
});

const nothing = { keys: [], unread: 0 };

describe("saved reminders in the Inbox", () => {
  it.live(
    "lists a saved message once its reminder fires, by when it fired, and only when asked",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const saved = yield* team.send(team.linus, team.generalId, "check the pricing page");
          const plain = yield* saveMessage(
            yield* team.accessOf(team.ada, team.generalId),
            yield* team.send(team.linus, team.generalId, "no reminder"),
            { remindAt: null },
          );
          assert.isNull(plain.remindAt);
          const item = yield* saveMessage(yield* team.accessOf(team.ada, team.generalId), saved, {
            remindAt: inAnHour(),
          });
          // Later than the saved message, but before its reminder fires.
          const mention = yield* team.send(
            team.linus,
            team.generalId,
            `${personToken(team.ada)} hi`,
          );
          yield* makeSavedRemindersDueForTests([item.id]);
          // Due, but the sweep has not come by yet.
          assert.deepStrictEqual((yield* team.shown(team.ada)).keys, [`mention:${mention}*`]);
          const before = {
            all: yield* team.inbox(team.ada, { includeSavedReminders: false }),
            unread: yield* team.inbox(team.ada, {
              includeSavedReminders: false,
              unreadsOnly: true,
            }),
          };

          const [claimed] = yield* claimDueSavedReminders(50, {
            onlyWorkspaceIds: [team.workspaceId],
          });
          assert.deepStrictEqual(yield* team.shown(team.ada), {
            keys: [`saved_reminder:${saved}*`, `mention:${mention}*`],
            unread: 2,
          });
          const [reminder] = (yield* team.inbox(team.ada)).items;
          if (reminder?.kind !== "saved_reminder") {
            assert.fail("expected a saved reminder first");
          }
          assert.strictEqual(
            reminder.activityAt.getTime(),
            new Date(claimed?.remindedAt ?? "").getTime(),
          );
          assert.deepInclude(reminder, {
            savedItemId: item.id,
            messageId: saved,
            parentMessageId: null,
            channelId: team.generalId,
            channelName: "general",
            excerpt: "check the pricing page",
            excerptCut: false,
            docShared: null,
          });
          assert.strictEqual(reminder.author?.userId, team.linus);

          // A client that does not ask gets exactly what it got before.
          assert.deepStrictEqual(
            {
              all: yield* team.inbox(team.ada, { includeSavedReminders: false }),
              unread: yield* team.inbox(team.ada, {
                includeSavedReminders: false,
                unreadsOnly: true,
              }),
            },
            before,
          );
          // It is no mention, thread or reaction, but counts whatever the filter.
          for (const filter of ["mentions", "threads", "reactions"] as const) {
            const page = yield* team.inbox(team.ada, { filter });
            assert.isFalse(page.items.some((each) => each.kind === "saved_reminder"));
            assert.strictEqual(page.unreadCount, 2);
          }
          // Nobody else has it.
          assert.deepStrictEqual(yield* team.shown(team.linus), nothing);
        }),
      ),
    timeout,
  );

  it.live(
    "leaves once completed, archived, removed or snoozed, and is unread again each time it fires",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const message = yield* team.send(team.linus, team.generalId, "remember this");
          const id = yield* team.saveAndFire(team.ada, team.generalId, message);
          const key = `saved_reminder:${message}`;
          const unread = { keys: [`${key}*`], unread: 1 };
          const read = { keys: [key], unread: 0 };
          assert.deepStrictEqual(yield* team.shown(team.ada), unread);

          yield* team.markRead(team.ada, team.generalId, message);
          assert.deepStrictEqual(yield* team.shown(team.ada), read);
          assert.lengthOf((yield* team.inbox(team.ada, { unreadsOnly: true })).items, 0);

          yield* team.update(team.ada, id, { remindAt: inAnHour() });
          assert.deepStrictEqual(yield* team.shown(team.ada), nothing);
          yield* team.fire(id);
          assert.deepStrictEqual(yield* team.shown(team.ada), unread);

          yield* markAllInboxRead(yield* team.memberOf(team.ada));
          assert.deepStrictEqual(yield* team.shown(team.ada), read);
          // Saving the message again with a new reminder is a new reminder too.
          yield* team.saveAndFire(team.ada, team.generalId, message);
          assert.deepStrictEqual(yield* team.shown(team.ada), unread);

          for (const status of ["completed", "archived"] as const) {
            yield* team.update(team.ada, id, { status });
            assert.deepStrictEqual(yield* team.shown(team.ada), nothing);
            // Back in progress, its reminder is still the one that fired.
            yield* team.update(team.ada, id, { status: "in_progress" });
            assert.deepStrictEqual(yield* team.shown(team.ada), unread);
          }
          yield* team.update(team.ada, id, { remindAt: null });
          assert.deepStrictEqual(yield* team.shown(team.ada), nothing);

          yield* team.saveAndFire(team.ada, team.generalId, message);
          yield* unsaveMessage(yield* team.accessOf(team.ada, team.generalId), message);
          assert.deepStrictEqual(yield* team.shown(team.ada), nothing);
        }),
      ),
    timeout,
  );

  it.live(
    "shows nothing its owner can no longer read, in the list and in the count",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const secret = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "secret",
            visibility: "private",
          });
          const ownerThere = yield* team.accessOf(team.owner, secret.id);
          yield* addChannelMember(ownerThere, team.ada);
          const hidden = yield* team.send(team.owner, secret.id, "private plans");
          yield* team.saveAndFire(team.ada, secret.id, hidden);
          const shown = { keys: [`saved_reminder:${hidden}*`], unread: 1 };
          assert.deepStrictEqual(yield* team.shown(team.ada), shown);
          const adaThere = yield* team.accessOf(team.ada, secret.id);
          yield* removeChannelMember(ownerThere, team.ada);
          assert.deepStrictEqual(yield* team.shown(team.ada), nothing);
          // Nor marks it with access read before.
          assert.instanceOf(
            yield* markInboxItemRead(adaThere, { kind: "saved_reminder", messageId: hidden }).pipe(
              Effect.flip,
            ),
            InboxItemNotFound,
          );
          yield* addChannelMember(ownerThere, team.ada);
          assert.deepStrictEqual(yield* team.shown(team.ada), shown);
          yield* deleteMessage(ownerThere, { messageId: hidden });
          assert.deepStrictEqual(yield* team.shown(team.ada), nothing);

          // Past what the workspace keeps, before the sweep that deletes it.
          const old = yield* team.send(team.linus, team.generalId, "old news");
          yield* team.saveAndFire(team.ada, team.generalId, old);
          assert.strictEqual((yield* team.shown(team.ada)).unread, 1);
          yield* execute(
            sql`update messages set created_at = now() - interval '8 days' where id = ${old}::uuid`,
          );
          yield* execute(
            sql`update workspaces set message_retention = '7d' where id = ${team.workspaceId}::uuid`,
          );
          assert.deepStrictEqual(yield* team.shown(team.ada), nothing);

          // A guest whose access ended has no Inbox at all.
          const guest = yield* team.add("Guest", "guest");
          yield* addChannelMember(ownerThere, guest);
          const message = yield* team.send(team.owner, secret.id, "for the guest");
          yield* team.saveAndFire(guest, secret.id, message);
          const guestMember = yield* team.memberOf(guest);
          assert.strictEqual((yield* team.shown(guest)).unread, 1);
          yield* endGuestAccessForTests({ workspaceId: team.workspaceId, userId: guest });
          const page = yield* listWorkspaceInbox(guestMember, {
            filter: "all",
            unreadsOnly: false,
            includeDocs: false,
            includePublicDocLinks: false,
            includeSavedReminders: true,
            docKinds: ["doc"],
            limit: 10,
          });
          assert.deepStrictEqual([page.items.length, page.unreadCount], [0, 0]);
        }),
      ),
    timeout,
  );

  it.live(
    "marks read only the person's own reminder that fired, in its channel",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const message = yield* team.send(team.owner, team.generalId, "both save this");
          yield* team.saveAndFire(team.ada, team.generalId, message);
          yield* team.saveAndFire(team.linus, team.generalId, message);
          const waiting = yield* team.send(team.owner, team.generalId, "not fired");
          yield* saveMessage(yield* team.accessOf(team.ada, team.generalId), waiting, {
            remindAt: inAnHour(),
          });
          const other = yield* createChannel(yield* team.memberOf(team.ada), {
            name: "other",
            visibility: "public",
          });
          for (const refused of [
            team.markRead(team.owner, team.generalId, message),
            team.markRead(team.ada, other.id, message),
            team.markRead(team.ada, team.generalId, waiting),
            team.markRead(team.ada, team.generalId, crypto.randomUUID()),
            team.markRead(team.ada, team.generalId, "not-an-id"),
          ]) {
            assert.instanceOf(yield* Effect.flip(refused), InboxItemNotFound);
          }
          yield* team.markRead(team.ada, team.generalId, message);
          yield* team.markRead(team.ada, team.generalId, message);
          assert.strictEqual((yield* team.shown(team.ada)).unread, 0);
          assert.strictEqual((yield* team.shown(team.linus)).unread, 1);
          // "Mark all as read" is the person's own too.
          yield* markAllInboxRead(yield* team.memberOf(team.ada));
          assert.strictEqual((yield* team.shown(team.linus)).unread, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps a newer firing unread when an older one, seen on another screen, is marked read",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const message = yield* team.send(team.linus, team.generalId, "again");
          const id = yield* team.saveAndFire(team.ada, team.generalId, message);
          yield* execute(
            sql`update saved_items set reminded_at = reminded_at - interval '1 minute' where id = ${id}::uuid`,
          );
          const seen = (yield* team.inbox(team.ada)).items[0]?.activityAt;
          // Snoozed on another screen, and fired again.
          yield* team.update(team.ada, id, { remindAt: inAnHour() });
          yield* team.fire(id);
          yield* team.markRead(team.ada, team.generalId, message, seen);
          assert.strictEqual((yield* team.shown(team.ada)).unread, 1);
          const now = (yield* team.inbox(team.ada)).items[0]?.activityAt;
          yield* team.markRead(team.ada, team.generalId, message, now);
          assert.strictEqual((yield* team.shown(team.ada)).unread, 0);
          // The stale screen's mark, late, changes nothing.
          yield* team.markRead(team.ada, team.generalId, message, seen);
          assert.strictEqual((yield* team.shown(team.ada)).unread, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps a reminder unread that was firing while everything was marked read",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const message = yield* team.send(team.linus, team.generalId, "just in time");
          const saved = yield* saveMessage(
            yield* team.accessOf(team.ada, team.generalId),
            message,
            { remindAt: inAnHour() },
          );
          const drizzle = drizzleOf(yield* Database);
          const stamped = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          // The claim's stamp, not committed yet: nobody can have seen it.
          const claim = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(
                sql`update saved_items set reminded_at = now() where id = ${saved.id}::uuid`,
              );
              yield* Deferred.succeed(stamped, undefined);
              yield* Deferred.await(release);
            }).pipe(Effect.mapError(toDatabaseError)),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(stamped);
          // Waits for nobody, or this would never answer.
          const { markedAllReadAt } = yield* markAllInboxRead(yield* team.memberOf(team.ada));
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(claim);
          const page = yield* team.inbox(team.ada);
          assert.isAtMost(page.items[0]?.activityAt.getTime() ?? 0, markedAllReadAt.getTime());
          assert.isTrue(page.items[0]?.isUnread);
          assert.strictEqual(page.unreadCount, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "shows a reminder in a muted channel, of one's own message, and of a doc card",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const own = yield* team.send(team.ada, team.generalId, "note to self");
          yield* team.saveAndFire(team.ada, team.generalId, own);
          const doc = yield* createDoc(yield* team.memberOf(team.linus), { title: "Launch plan" });
          const { docId } = yield* findDocAccess(yield* team.memberOf(team.linus), doc.id);
          const card = yield* postDocCard(yield* team.accessOf(team.linus, team.generalId), {
            docId,
            title: "Launch plan",
            role: "view",
          });
          yield* team.saveAndFire(team.ada, team.generalId, card.message.id);
          yield* setChannelNotify(yield* team.accessOf(team.ada, team.generalId), "nothing");
          const { items } = yield* team.inbox(team.ada);
          assert.deepStrictEqual(
            items.map((item) => item.itemKey),
            [`saved_reminder:${card.message.id}`, `saved_reminder:${own}`],
          );
          const [cardItem, ownItem] = items;
          assert.isTrue(cardItem?.kind === "saved_reminder" && ownItem?.kind === "saved_reminder");
          if (cardItem?.kind === "saved_reminder" && ownItem?.kind === "saved_reminder") {
            assert.deepStrictEqual(cardItem.docShared, {
              docId,
              title: "Launch plan",
              role: "view",
            });
            assert.strictEqual(ownItem.author?.userId, team.ada);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "pages through every item once when several kinds share one time",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const expected: Array<string> = [];
          for (let index = 0; index < 3; index += 1) {
            const mention = yield* team.send(
              team.linus,
              team.generalId,
              `${personToken(team.ada)} ${index}`,
            );
            yield* team.saveAndFire(team.ada, team.generalId, mention);
            expected.push(`mention:${mention}`, `saved_reminder:${mention}`);
          }
          // One instant for all, with microseconds a `Date` would cut.
          const instant = sql`'2026-12-07T10:00:00.123456Z'::timestamptz`;
          yield* execute(
            sql`update messages set created_at = ${instant} where channel_id = ${team.generalId}::uuid`,
          );
          yield* execute(
            sql`update saved_items set reminded_at = ${instant} where workspace_id = ${team.workspaceId}::uuid`,
          );
          // The larger key first, byte by byte.
          expected.sort((a, b) => (a < b ? 1 : -1));
          for (const [limit, unreadsOnly] of [
            [1, false],
            [2, false],
            [4, true],
          ] as const) {
            const seen: Array<InboxItemDetails> = [];
            let before: InboxCursor | undefined;
            for (;;) {
              const page: Effect.Success<ReturnType<typeof team.inbox>> = yield* team.inbox(
                team.ada,
                { limit, unreadsOnly, ...(before === undefined ? {} : { before }) },
              );
              assert.strictEqual(page.unreadCount, 6);
              seen.push(...page.items);
              if (page.nextBefore === null) {
                break;
              }
              before = page.nextBefore;
            }
            assert.deepStrictEqual(
              seen.map((item) => item.itemKey),
              expected,
            );
          }
        }),
      ),
    timeout,
  );
});

describe("the saved reminders' plan", () => {
  it.live(
    "walks only the page's reminders of someone with thousands of saved messages",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          for (const authorUserId of [team.linus, team.owner]) {
            yield* insertMessagesForTests({
              workspaceId: team.workspaceId,
              channelId: team.generalId,
              authorUserId,
              count: 1_500,
            });
          }
          // Ada saved every one, and Linus too; one in ten of Ada's fired.
          yield* execute(
            sql`insert into saved_items (workspace_id, user_id, channel_id, message_id, remind_at, reminded_at)
              select workspace_id, saver, channel_id, id,
                case when sequence % 10 = 0 then now() end,
                case when sequence % 10 = 0 then now() - sequence * interval '1 minute' end
              from messages cross join unnest(array[${team.ada}, ${team.linus}]) as saver
              where channel_id = ${team.generalId}::uuid`,
          );
          yield* analyzePlanDatabase;
          const statement = inboxStatement(yield* team.memberOf(team.ada), {
            filter: "all",
            unreadsOnly: false,
            includeDocs: false,
            includePublicDocLinks: false,
            includeSavedReminders: true,
            docKinds: ["doc"],
            limit: 30,
          });
          const nodes = yield* inTransaction(drizzleOf(yield* Database), (tx) =>
            Effect.gen(function* () {
              const result = yield* tx.execute(sql`explain (analyze, format json) ${statement}`);
              return planNodes(decodeExplained(result.rows)[0]["QUERY PLAN"][0].Plan);
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          const scans = nodes.filter((node) => node["Index Name"] === "saved_items_reminded_idx");
          assert.isAbove(scans.length, 0);
          for (const scan of scans) {
            // The page's 31, or the 100 the count stops at; never every saved message.
            assert.isAtMost(rowsVisited(scan), 300);
          }
          assert.isFalse(
            nodes.some(
              (node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "saved_items",
            ),
          );
        }),
      ),
    planTestTimeout,
  );
});

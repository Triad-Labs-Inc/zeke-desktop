import { assert, describe, it } from "@effect/vitest";
import type { InboxFilter } from "@zeke/shared/inboxFilters";
import { and, eq, sql } from "drizzle-orm";
import { Deferred, Effect, Fiber } from "effect";
import { Database, drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import { inboxStatement } from "../src/inbox.ts";
import {
  addChannelMember,
  countInboxUnread,
  createChannel,
  createDoc,
  createDocComment,
  createWorkspace,
  deleteDoc,
  findChannelAccess,
  findDocAccess,
  findWorkspaceMember,
  type InboxDocCommentDetails,
  InboxItemNotFound,
  type InboxItemDetails,
  leaveChannel,
  listWorkspaceInbox,
  markAllInboxRead,
  markDocCommentInboxItemRead,
  replyToDocComment,
  shareDoc,
  unshareDoc,
} from "../src/index.ts";
import { type WorkspaceRole, workspaceMembers } from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  decodeExplained,
  insertUser,
  type PlanNode,
  planNodes,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * Doc comments in the Inbox against the real local Postgres: who a
 * comment or reply reaches (never its author, never a viewer), mentions,
 * grouping per comment, read state, and that access is read live: a
 * person downgraded to `view`, unshared, out of the channel, expired, or
 * whose doc is deleted loses the item and its unread count at once.
 */

const user = (userId: string) => ({ kind: "user", userId }) as const;
const channel = (channelId: string) => ({ kind: "channel", channelId }) as const;

const makeTeam = (name = "Fernhill") =>
  Effect.gen(function* () {
    const founder = yield* insertUser(`${name} founder`);
    const workspace = yield* createWorkspace({ name, userId: founder });
    const add = (userName: string, role: WorkspaceRole = "member", accessEndsAt?: Date) =>
      Effect.gen(function* () {
        const userId = yield* insertUser(userName);
        yield* addWorkspaceMemberForTests({
          workspaceId: workspace.id,
          userId,
          role,
          ...(accessEndsAt === undefined ? {} : { accessEndsAt }),
        });
        return userId;
      });
    const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
    const docOf = (userId: string, docId: string) =>
      Effect.flatMap(memberOf(userId), (member) => findDocAccess(member, docId));
    const owned = (userId: string, title = "Launch plan") =>
      Effect.gen(function* () {
        const doc = yield* createDoc(yield* memberOf(userId), { title });
        return yield* docOf(userId, doc.id);
      });
    const inbox = (
      userId: string,
      input: {
        readonly filter?: InboxFilter;
        readonly limit?: number;
        readonly includeDocs?: boolean;
        readonly includePublicDocLinks?: boolean;
      } = {},
    ) =>
      Effect.flatMap(memberOf(userId), (member) =>
        listWorkspaceInbox(member, {
          filter: input.filter ?? "all",
          unreadsOnly: false,
          includeDocs: input.includeDocs ?? true,
          includePublicDocLinks: input.includePublicDocLinks ?? true,
          includeSavedReminders: false,
          docKinds: ["doc"],
          limit: input.limit ?? 100,
        }),
      );
    /** The doc comment items of `userId`'s Inbox, and its unread count. */
    const docItems = (userId: string, filter: InboxFilter = "all") =>
      Effect.map(inbox(userId, { filter }), (page) => ({
        items: page.items.filter(
          (item: InboxItemDetails): item is InboxDocCommentDetails => item.kind === "doc_comment",
        ),
        unreadCount: page.unreadCount,
      }));
    return { workspace, founder, add, memberOf, docOf, owned, inbox, docItems };
  });

/** Maya's doc, shared with an editor (Eli), a commenter (Cora) and a viewer (Vic). */
const sharedDoc = Effect.gen(function* () {
  const team = yield* makeTeam();
  const maya = yield* team.add("Maya");
  const eli = yield* team.add("Eli");
  const cora = yield* team.add("Cora");
  const vic = yield* team.add("Vic");
  const zed = yield* team.add("Zed");
  const doc = yield* team.owned(maya);
  yield* shareDoc(doc, { target: user(eli), role: "edit" });
  yield* shareDoc(doc, { target: user(cora), role: "comment" });
  yield* shareDoc(doc, { target: user(vic), role: "view" });
  yield* shareDoc(doc, { target: user(zed), role: "comment" });
  const accessOf = (userId: string) => team.docOf(userId, doc.docId);
  return { team, maya, eli, cora, vic, zed, docId: doc.docId, accessOf };
});

const sorted = (ids: ReadonlyArray<string>) => [...ids].toSorted();

describe("doc comments in the Inbox", () => {
  it.live(
    "lists a comment on someone's doc in its owner's Inbox, unread, not under Mentions",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, cora, accessOf, docId } = yield* sharedDoc;
          const created = yield* createDocComment(yield* accessOf(cora), {
            body: "Is this the final date?",
            quote: "March 3",
          });
          assert.deepStrictEqual(created.inboxUserIds, [maya]);

          const owner = yield* team.docItems(maya);
          assert.strictEqual(owner.items.length, 1);
          const [item] = owner.items;
          assert.strictEqual(item?.itemKey, `doc_comment:${created.comment.id}`);
          assert.strictEqual(item?.commentId, created.comment.id);
          assert.strictEqual(item?.docId, docId);
          assert.strictEqual(item?.docTitle, "Launch plan");
          assert.strictEqual(item?.reason, "comment");
          assert.strictEqual(item?.author.userId, cora);
          assert.strictEqual(item?.author.name, "Cora");
          assert.strictEqual(item?.quote, "March 3");
          assert.strictEqual(item?.excerpt, "Is this the final date?");
          assert.isFalse(item?.excerptCut);
          assert.strictEqual(item?.replyCount, 0);
          assert.isTrue(item?.isUnread);
          assert.strictEqual(item?.activityAt.getTime(), created.comment.createdAt.getTime());
          assert.strictEqual(owner.unreadCount, 1);

          assert.deepStrictEqual((yield* team.docItems(maya, "mentions")).items, []);
          assert.deepStrictEqual((yield* team.docItems(maya, "threads")).items, []);
          assert.deepStrictEqual((yield* team.docItems(maya, "reactions")).items, []);
          // Its author and someone it does not concern get nothing.
          assert.deepStrictEqual(yield* team.docItems(cora), { items: [], unreadCount: 0 });
          assert.deepStrictEqual(yield* team.docItems(eli), { items: [], unreadCount: 0 });
        }),
      ),
    timeout,
  );

  it.live(
    "leaves doc comments out of the page and the unread count unless asked for them",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, cora, accessOf } = yield* sharedDoc;
          yield* createDocComment(yield* accessOf(cora), { body: "Is this final?", quote: "" });

          const without = yield* team.inbox(maya, { includeDocs: false });
          assert.deepStrictEqual(without.items, []);
          assert.strictEqual(without.unreadCount, 0);
          const withDocs = yield* team.inbox(maya, { includeDocs: true });
          assert.deepStrictEqual(
            withDocs.items.map((item) => item.kind),
            ["doc_comment"],
          );
          assert.strictEqual(withDocs.unreadCount, 1);
          const member = yield* team.memberOf(maya);
          assert.strictEqual(
            yield* countInboxUnread(member, {
              includeDocs: false,
              includePublicDocLinks: false,
              includeSavedReminders: false,
              docKinds: ["doc"],
            }),
            0,
          );
          assert.strictEqual(
            yield* countInboxUnread(member, {
              includeDocs: true,
              includePublicDocLinks: false,
              includeSavedReminders: false,
              docKinds: ["doc"],
            }),
            1,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "lists a mention in a comment or a reply under All and Mentions",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, cora, zed, accessOf } = yield* sharedDoc;
          const created = yield* createDocComment(yield* accessOf(cora), {
            body: "Eli, can you check?",
            quote: "",
            mentionedUserIds: [eli],
          });
          assert.deepStrictEqual(created.inboxUserIds, sorted([maya, eli]));
          for (const filter of ["all", "mentions"] as const) {
            const { items, unreadCount } = yield* team.docItems(eli, filter);
            assert.strictEqual(items.length, 1, filter);
            assert.strictEqual(items[0]?.reason, "mention");
            assert.strictEqual(items[0]?.quote, "");
            assert.isTrue(items[0]?.isUnread);
            assert.strictEqual(unreadCount, 1);
          }

          // A reply that mentions Zed, who is not otherwise in the comment.
          const replied = yield* replyToDocComment(yield* accessOf(eli), created.comment.id, {
            body: "Zed knows the date.",
            mentionedUserIds: [zed],
          });
          assert.deepStrictEqual(replied.inboxUserIds, sorted([maya, cora, zed]));
          const zedMentions = yield* team.docItems(zed, "mentions");
          assert.strictEqual(zedMentions.items.length, 1);
          assert.strictEqual(zedMentions.items[0]?.reason, "mention");
          assert.strictEqual(zedMentions.items[0]?.author.userId, eli);
          assert.strictEqual(zedMentions.items[0]?.excerpt, "Zed knows the date.");
          assert.strictEqual(zedMentions.items[0]?.replyCount, 1);
          // Eli's own reply is not news to Eli: the item stays at Cora's mention.
          const eliItems = yield* team.docItems(eli);
          assert.strictEqual(
            eliItems.items[0]?.activityAt.getTime(),
            created.comment.createdAt.getTime(),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "groups replies per comment by the newest, reaching its author, earlier repliers and the owner, never the replier",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, cora, zed, vic, accessOf } = yield* sharedDoc;
          const created = yield* createDocComment(yield* accessOf(cora), {
            body: "First draft of the date.",
            quote: "Date",
          });
          const first = yield* replyToDocComment(yield* accessOf(eli), created.comment.id, {
            body: "Looks right.",
          });
          assert.deepStrictEqual(first.inboxUserIds, sorted([maya, cora]));
          const second = yield* replyToDocComment(yield* accessOf(zed), created.comment.id, {
            body: "Agreed, ship it.",
          });
          assert.deepStrictEqual(second.inboxUserIds, sorted([maya, cora, eli]));

          for (const userId of [maya, cora, eli]) {
            const { items } = yield* team.docItems(userId);
            assert.strictEqual(items.length, 1, "one item per comment");
            assert.strictEqual(items[0]?.reason, "reply");
            assert.strictEqual(items[0]?.author.userId, zed);
            assert.strictEqual(items[0]?.excerpt, "Agreed, ship it.");
            assert.strictEqual(items[0]?.replyCount, 2);
            assert.strictEqual(items[0]?.activityAt.getTime(), second.reply.createdAt.getTime());
          }
          // The last replier has nothing newer than their own reply; Vic only views.
          assert.deepStrictEqual((yield* team.docItems(zed)).items, []);
          assert.deepStrictEqual((yield* team.docItems(vic)).items, []);

          // A reply by the owner reaches the comment's author and the earlier repliers.
          const third = yield* replyToDocComment(yield* accessOf(maya), created.comment.id, {
            body: "Thanks all.",
          });
          assert.deepStrictEqual(third.inboxUserIds, sorted([cora, eli, zed]));
          const zedItems = yield* team.docItems(zed);
          assert.strictEqual(zedItems.items[0]?.author.userId, maya);
          assert.strictEqual(zedItems.items[0]?.replyCount, 3);
        }),
      ),
    timeout,
  );

  it.live(
    "never reaches a viewer, even mentioned, nor someone downgraded to view, who cannot mark it read",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, cora, vic, accessOf, docId } = yield* sharedDoc;
          const created = yield* createDocComment(yield* accessOf(cora), {
            body: "Vic and Eli, look.",
            quote: "",
            mentionedUserIds: [vic, eli],
          });
          assert.deepStrictEqual(created.inboxUserIds, sorted([maya, eli]));
          assert.deepStrictEqual(yield* team.docItems(vic), { items: [], unreadCount: 0 });
          assert.deepStrictEqual((yield* team.docItems(vic, "mentions")).items, []);
          const viewerRefused = yield* markDocCommentInboxItemRead(
            yield* accessOf(vic),
            created.comment.id,
          ).pipe(Effect.flip);
          assert.instanceOf(viewerRefused, InboxItemNotFound);

          // A reply that mentions a viewer reaches no viewer either.
          const replied = yield* replyToDocComment(yield* accessOf(eli), created.comment.id, {
            body: "Vic, see above.",
            mentionedUserIds: [vic],
          });
          assert.notInclude(replied.inboxUserIds, vic);

          assert.strictEqual((yield* team.docItems(eli)).unreadCount, 1);
          const owner = yield* team.docOf(maya, docId);
          yield* shareDoc(owner, { target: user(eli), role: "view" });
          assert.deepStrictEqual(yield* team.docItems(eli), { items: [], unreadCount: 0 });
          assert.deepStrictEqual((yield* team.docItems(eli, "mentions")).items, []);
          const downgradedRefused = yield* markDocCommentInboxItemRead(
            yield* accessOf(eli),
            created.comment.id,
          ).pipe(Effect.flip);
          assert.instanceOf(downgradedRefused, InboxItemNotFound);

          // Back to `comment`: the item is back, as the rows never moved.
          yield* shareDoc(owner, { target: user(eli), role: "comment" });
          assert.strictEqual((yield* team.docItems(eli)).items.length, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "drops the item and its unread count at once when access goes or the doc is deleted",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, cora, accessOf, docId } = yield* sharedDoc;
          const created = yield* createDocComment(yield* accessOf(cora), {
            body: "Eli, a question.",
            quote: "",
            mentionedUserIds: [eli],
          });
          assert.strictEqual((yield* team.docItems(eli)).unreadCount, 1);
          const owner = yield* team.docOf(maya, docId);
          yield* unshareDoc(owner, { target: user(eli) });
          assert.deepStrictEqual(yield* team.docItems(eli), { items: [], unreadCount: 0 });

          assert.strictEqual((yield* team.docItems(maya)).unreadCount, 1);
          yield* deleteDoc(yield* team.memberOf(maya), docId);
          assert.deepStrictEqual(yield* team.docItems(maya), { items: [], unreadCount: 0 });
          assert.deepStrictEqual(yield* team.docItems(cora), { items: [], unreadCount: 0 });
          assert.isString(created.comment.id);
        }),
      ),
    timeout,
  );

  it.live(
    "follows a channel entry live: in the channel with comment, yes; out of it, or expired, no",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Channelside");
          // An admin, who may add a guest to a channel.
          const maya = yield* team.add("Maya", "admin");
          const bram = yield* team.add("Bram");
          const gina = yield* team.add("Gina", "guest", new Date(Date.now() + 86_400_000));
          const ops = yield* createChannel(yield* team.memberOf(maya), {
            name: "ops",
            visibility: "private",
          });
          const opsAccess = yield* findChannelAccess(yield* team.memberOf(maya), ops.id);
          yield* addChannelMember(opsAccess, bram);
          yield* addChannelMember(opsAccess, gina);
          const doc = yield* team.owned(maya);
          yield* shareDoc(doc, { target: channel(ops.id), role: "comment" });

          const created = yield* createDocComment(yield* team.docOf(maya, doc.docId), {
            body: "Bram and Gina, please read.",
            quote: "",
            mentionedUserIds: [bram, gina],
          });
          assert.deepStrictEqual(created.inboxUserIds, sorted([bram, gina]));
          assert.strictEqual((yield* team.docItems(bram)).items.length, 1);
          assert.strictEqual((yield* team.docItems(gina)).unreadCount, 1);

          yield* leaveChannel(yield* findChannelAccess(yield* team.memberOf(bram), ops.id));
          assert.deepStrictEqual(yield* team.docItems(bram), { items: [], unreadCount: 0 });

          // Gina's guest access ends: her Inbox is empty, whatever her rows say.
          const guestMember = yield* team.memberOf(gina);
          yield* drizzleOf(yield* Database)
            .update(workspaceMembers)
            .set({ accessEndsAt: new Date(Date.now() - 60_000) })
            .where(
              and(
                eq(workspaceMembers.workspaceId, team.workspace.id),
                eq(workspaceMembers.userId, gina),
              ),
            );
          const expired = yield* listWorkspaceInbox(guestMember, {
            filter: "all",
            unreadsOnly: false,
            includeDocs: true,
            includePublicDocLinks: true,
            includeSavedReminders: false,
            docKinds: ["doc"],
            limit: 100,
          });
          assert.deepStrictEqual(expired.items, []);
          assert.strictEqual(expired.unreadCount, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "marks one comment read up to now, unread again on a newer reply, and read by Mark all as read",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, cora, accessOf } = yield* sharedDoc;
          const created = yield* createDocComment(yield* accessOf(cora), {
            body: "Please review.",
            quote: "",
          });
          const marked = yield* markDocCommentInboxItemRead(
            yield* accessOf(maya),
            created.comment.id,
          );
          assert.strictEqual(marked.commentId, created.comment.id);
          const read = yield* team.docItems(maya);
          assert.isFalse(read.items[0]?.isUnread);
          assert.strictEqual(read.unreadCount, 0);
          // Marking twice stores the same.
          yield* markDocCommentInboxItemRead(yield* accessOf(maya), created.comment.id);

          yield* replyToDocComment(yield* accessOf(eli), created.comment.id, {
            body: "Reviewed.",
          });
          const again = yield* team.docItems(maya);
          assert.isTrue(again.items[0]?.isUnread);
          assert.strictEqual(again.items[0]?.reason, "reply");
          assert.strictEqual(again.unreadCount, 1);

          yield* markAllInboxRead(yield* team.memberOf(maya));
          const allRead = yield* team.docItems(maya);
          assert.isFalse(allRead.items[0]?.isUnread);
          assert.strictEqual(allRead.unreadCount, 0);

          // Someone a comment does not concern, or a made-up id, cannot mark it.
          const unconcerned = yield* markDocCommentInboxItemRead(
            yield* accessOf(eli),
            crypto.randomUUID(),
          ).pipe(Effect.flip);
          assert.instanceOf(unconcerned, InboxItemNotFound);
          const notUuid = yield* markDocCommentInboxItemRead(
            yield* accessOf(maya),
            "not-a-uuid",
          ).pipe(Effect.flip);
          assert.instanceOf(notUuid, InboxItemNotFound);
        }),
      ),
    timeout,
  );

  it.live(
    "shows the author, text and reason of one event: never an earlier mention as a later replier's",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, cora, accessOf } = yield* sharedDoc;
          const created = yield* createDocComment(yield* accessOf(eli), {
            body: "Maya, please confirm.",
            quote: "",
            mentionedUserIds: [maya],
          });
          yield* replyToDocComment(yield* accessOf(cora), created.comment.id, {
            body: "I can confirm too.",
          });
          // Under All, the item is at Cora's reply, which does not mention Maya.
          const all = yield* team.docItems(maya);
          assert.strictEqual(all.items[0]?.author.userId, cora);
          assert.strictEqual(all.items[0]?.excerpt, "I can confirm too.");
          assert.strictEqual(all.items[0]?.reason, "reply");
          assert.isTrue(all.items[0]?.isUnread);
          // Under Mentions, the item is at Eli's mention itself.
          const mentions = yield* team.docItems(maya, "mentions");
          assert.strictEqual(mentions.items[0]?.author.userId, eli);
          assert.strictEqual(mentions.items[0]?.excerpt, "Maya, please confirm.");
          assert.strictEqual(mentions.items[0]?.reason, "mention");
          assert.strictEqual(
            mentions.items[0]?.activityAt.getTime(),
            created.comment.createdAt.getTime(),
          );
          // A reply that mentions Maya is a mention by its own author.
          yield* replyToDocComment(yield* accessOf(cora), created.comment.id, {
            body: "Maya, one more thing.",
            mentionedUserIds: [maya],
          });
          const mentioned = yield* team.docItems(maya);
          assert.strictEqual(mentioned.items[0]?.author.userId, cora);
          assert.strictEqual(mentioned.items[0]?.excerpt, "Maya, one more thing.");
          assert.strictEqual(mentioned.items[0]?.reason, "mention");
        }),
      ),
    timeout,
  );

  it.live(
    "orders comment and reply times by the doc's lock, each after every earlier one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { eli, cora, maya, accessOf } = yield* sharedDoc;
          const created = yield* createDocComment(yield* accessOf(cora), {
            body: "First.",
            quote: "",
          });
          const times = [created.comment.createdAt.getTime()];
          for (const [index, author] of [eli, maya, eli, cora, maya].entries()) {
            const replied = yield* replyToDocComment(yield* accessOf(author), created.comment.id, {
              body: `Reply ${index}.`,
            });
            times.push(replied.reply.createdAt.getTime());
          }
          const second = yield* createDocComment(yield* accessOf(eli), {
            body: "Second.",
            quote: "",
          });
          times.push(second.comment.createdAt.getTime());
          // Milliseconds in JS: compare the exact microseconds in Postgres too.
          const drizzle = drizzleOf(yield* Database);
          const { rows } = yield* drizzle
            .execute<{ readonly ordered: boolean }>(
              sql`select bool_and(at > previous) as ordered from (
                select at, lag(at) over (order by at, id) as previous from (
                  select created_at as at, id from doc_comments where doc_id = ${created.comment.docId}::uuid
                  union all
                  select created_at, id from doc_comment_replies where doc_id = ${created.comment.docId}::uuid
                ) as events
              ) as pairs where previous is not null`,
            )
            .pipe(Effect.mapError(toDatabaseError));
          assert.isTrue(rows[0]?.ordered);
          assert.deepStrictEqual(
            times,
            [...times].toSorted((a, b) => a - b),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "leaves a reply unread that was waiting on the doc's lock while the item was marked read",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, cora, accessOf, docId } = yield* sharedDoc;
          const created = yield* createDocComment(yield* accessOf(cora), {
            body: "Please review.",
            quote: "",
          });
          const drizzle = drizzleOf(yield* Database);
          const holding = yield* Deferred.make<number>();
          const release = yield* Deferred.make<void>();
          // Another doc write holds the doc's lock while Eli's reply starts.
          const holder = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`select id from docs where id = ${docId}::uuid for update`);
              const { rows } = yield* tx.execute<{ readonly pid: number }>(
                sql`select pg_backend_pid()::int as pid`,
              );
              yield* Deferred.succeed(holding, rows[0]?.pid ?? 0);
              yield* Deferred.await(release);
            }).pipe(Effect.mapError(toDatabaseError)),
          ).pipe(Effect.forkChild);
          const holderPid = yield* Deferred.await(holding);
          const replying = yield* replyToDocComment(yield* accessOf(eli), created.comment.id, {
            body: "Reviewed.",
          }).pipe(Effect.forkChild);
          // Wait until the reply's transaction is blocked specifically on `holder`'s lock.
          const isBlocked = drizzle
            .execute(
              sql`select 1 from pg_stat_activity
                where datname = current_database()
                  and ${holderPid}::int = any(pg_blocking_pids(pid))`,
            )
            .pipe(
              Effect.map((result) => result.rows.length > 0),
              Effect.mapError(toDatabaseError),
            );
          let blocked = yield* isBlocked;
          for (let tries = 0; !blocked && tries < 500; tries++) {
            yield* Effect.sleep("10 millis");
            blocked = yield* isBlocked;
          }
          if (!blocked) {
            assert.fail("The reply never waited on the doc's lock.");
          }
          yield* markDocCommentInboxItemRead(yield* accessOf(maya), created.comment.id);
          const read = yield* team.docItems(maya);
          assert.isFalse(read.items[0]?.isUnread);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holder);
          const replied = yield* Fiber.join(replying);

          const { rows } = yield* drizzle
            .execute<{ readonly read_at: Date; readonly after: boolean }>(
              sql`select doc_read.read_at, reply.created_at > doc_read.read_at as after
                from doc_comment_inbox_reads as doc_read
                join doc_comment_replies as reply on reply.id = ${replied.reply.id}::uuid
                where doc_read.comment_id = ${created.comment.id}::uuid
                  and doc_read.user_id = ${maya}`,
            )
            .pipe(Effect.mapError(toDatabaseError));
          // Read up to the comment, the newest event it saw, not to its own time.
          assert.strictEqual(
            new Date(rows[0]?.read_at ?? 0).getTime(),
            created.comment.createdAt.getTime(),
          );
          assert.isTrue(rows[0]?.after);
          const again = yield* team.docItems(maya);
          assert.isTrue(again.items[0]?.isUnread);
          assert.strictEqual(again.items[0]?.excerpt, "Reviewed.");
          assert.strictEqual(again.unreadCount, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a mark read with access read before it was downgraded to view or removed",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, cora, accessOf, docId } = yield* sharedDoc;
          const created = yield* createDocComment(yield* accessOf(eli), {
            body: "Cora, look.",
            quote: "",
            mentionedUserIds: [cora],
          });
          const stale = yield* accessOf(cora);
          assert.strictEqual(stale.docRole, "comment");
          const drizzle = drizzleOf(yield* Database);
          const readRows = drizzle
            .execute<{ readonly count: number }>(
              sql`select count(*)::int as count from doc_comment_inbox_reads
                where comment_id = ${created.comment.id}::uuid and user_id = ${cora}`,
            )
            .pipe(
              Effect.map((result) => result.rows[0]?.count),
              Effect.mapError(toDatabaseError),
            );
          const owner = yield* team.docOf(maya, docId);

          yield* shareDoc(owner, { target: user(cora), role: "view" });
          const downgraded = yield* markDocCommentInboxItemRead(stale, created.comment.id).pipe(
            Effect.flip,
          );
          assert.instanceOf(downgraded, InboxItemNotFound);
          assert.strictEqual(yield* readRows, 0);

          yield* shareDoc(owner, { target: user(cora), role: "comment" });
          yield* unshareDoc(owner, { target: user(cora) });
          const removed = yield* markDocCommentInboxItemRead(stale, created.comment.id).pipe(
            Effect.flip,
          );
          assert.instanceOf(removed, InboxItemNotFound);
          assert.strictEqual(yield* readRows, 0);

          // With `comment` again, the same access marks it.
          yield* shareDoc(owner, { target: user(cora), role: "comment" });
          yield* markDocCommentInboxItemRead(stale, created.comment.id);
          assert.strictEqual(yield* readRows, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "pages across doc comment items with the cursor, newest first",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, cora, accessOf } = yield* sharedDoc;
          const ids: Array<string> = [];
          for (const body of ["One", "Two", "Three"]) {
            const created = yield* createDocComment(yield* accessOf(cora), { body, quote: "" });
            ids.push(created.comment.id);
          }
          const member = yield* team.memberOf(maya);
          const seen: Array<string> = [];
          let before: { readonly activityAt: string; readonly itemKey: string } | undefined;
          for (let page = 0; page < 5; page++) {
            const answer = yield* listWorkspaceInbox(member, {
              filter: "all",
              unreadsOnly: false,
              includeDocs: true,
              includePublicDocLinks: true,
              includeSavedReminders: false,
              docKinds: ["doc"],
              limit: 1,
              before,
            });
            seen.push(...answer.items.map((item) => item.itemKey));
            if (answer.nextBefore === null) {
              break;
            }
            before = answer.nextBefore;
          }
          assert.deepStrictEqual(
            seen,
            ids.toReversed().map((id) => `doc_comment:${id}`),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "stays inside its workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { cora, accessOf } = yield* sharedDoc;
          const created = yield* createDocComment(yield* accessOf(cora), {
            body: "Here only.",
            quote: "",
          });
          const other = yield* makeTeam("Elsewhere");
          const olive = yield* other.add("Olive");
          const otherDoc = yield* other.owned(olive);
          assert.deepStrictEqual(yield* other.docItems(olive), { items: [], unreadCount: 0 });
          const crossed = yield* markDocCommentInboxItemRead(otherDoc, created.comment.id).pipe(
            Effect.flip,
          );
          assert.instanceOf(crossed, InboxItemNotFound);
        }),
      ),
    timeout,
  );
});

describe("doc comments in the Inbox's plan", () => {
  it.live(
    "reads the person's commentable docs through their entries, and each doc's comments and replies through their indexes",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Planfield");
          const grace = yield* team.add("Grace");
          const maya = yield* team.add("Maya");
          const linus = yield* team.add("Linus");
          // Thousands of Grace's docs, two hundred of them Maya may comment
          // on and every one Linus may view; three comments by Grace on
          // each, a few mentioning Maya, and a reply by Linus to each.
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(
            sql`insert into docs (workspace_id, owner_id, title)
              select ${team.workspace.id}::uuid, ${grace}, 'Doc ' || n
              from generate_series(1, 4000) as n`,
          );
          yield* drizzle.execute(
            sql`insert into doc_access (workspace_id, doc_id, user_id, role)
              select workspace_id, id, ${maya}, 'comment' from docs
              where workspace_id = ${team.workspace.id}::uuid
                and substr(title, 5)::int % 20 = 0
              union all
              select workspace_id, id, ${linus}, 'view' from docs
              where workspace_id = ${team.workspace.id}::uuid`,
          );
          yield* drizzle.execute(
            sql`insert into doc_comments (workspace_id, doc_id, author_id, body, mentioned_user_ids, created_at)
              select doc.workspace_id, doc.id, ${grace}, 'Comment ' || n,
                case when n = 1 and substr(doc.title, 5)::int % 100 = 0
                  then array[${maya}]::text[] else '{}'::text[] end,
                now() - (substr(doc.title, 5)::int * interval '1 minute') - n * interval '1 second'
              from docs as doc cross join generate_series(1, 3) as n
              where doc.workspace_id = ${team.workspace.id}::uuid`,
          );
          yield* drizzle.execute(
            sql`insert into doc_comment_replies (workspace_id, doc_id, comment_id, author_id, body, created_at)
              select workspace_id, doc_id, id, ${linus}, 'Reply', created_at + interval '1 millisecond'
              from doc_comments where workspace_id = ${team.workspace.id}::uuid`,
          );
          yield* analyzePlanDatabase;
          const statement = inboxStatement(yield* team.memberOf(maya), {
            filter: "all",
            unreadsOnly: false,
            includeDocs: true,
            includePublicDocLinks: true,
            includeSavedReminders: false,
            docKinds: ["doc"],
            limit: 30,
          });
          const nodes = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              const result = yield* tx.execute(sql`explain (analyze, format json) ${statement}`);
              return planNodes(decodeExplained(result.rows)[0]["QUERY PLAN"][0].Plan);
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          const indexes = nodes.flatMap((node: PlanNode) =>
            node["Index Name"] === undefined ? [] : [node["Index Name"]],
          );
          assert.include(indexes, "doc_access_workspace_id_user_id_idx");
          assert.include(indexes, "doc_comments_workspace_id_doc_id_created_at_idx");
          assert.include(indexes, "doc_comment_replies_comment_id_idx");
          // Never every doc, entry, comment or reply of the workspace.
          for (const relation of ["docs", "doc_access", "doc_comments", "doc_comment_replies"]) {
            assert.deepStrictEqual(
              nodes.filter(
                (node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === relation,
              ),
              [],
              relation,
            );
          }
          const page = yield* team.inbox(maya, { limit: 30 });
          assert.lengthOf(page.items, 30);
          assert.isTrue(page.hasMore);
          assert.strictEqual(page.unreadCount, 40);
        }),
      ),
    planTestTimeout,
  );
});

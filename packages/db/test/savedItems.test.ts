import { assert, describe, it } from "@effect/vitest";
import { Effect, Predicate } from "effect";
import {
  addChannelMember,
  claimDueSavedReminders,
  countDueSavedItems,
  createChannel,
  createWorkspace,
  deleteMessage,
  deleteSavedItem,
  findChannelAccess,
  findWorkspaceMember,
  listChannelsOf,
  listMessagesBefore,
  listSavedItems,
  readPushRecipientForSavedReminder,
  removeChannelMember,
  saveMessage,
  type SavedItemsCursor,
  type SavedItemsPage,
  type SavedItemsQuery,
  sendMessage,
  unsaveMessage,
  updateSavedItem,
} from "../src/index.ts";
import type { WorkspaceRole } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  endGuestAccessForTests,
  makeSavedRemindersDueForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * "Save for later" against the real local Postgres: saving and unsaving,
 * the statuses and reminders, each person's isolation, what drops out of
 * reach (a private channel left, a deleted message), the list's order and
 * counts, and the reminder claim by Postgres' clock.
 */

/** Moves a saved item's reminder `minutes` into the past, by Postgres' clock. */
const makeDue = (savedItemId: string, minutes = 5) =>
  makeSavedRemindersDueForTests([savedItemId], minutes);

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
  const save = (userId: string, channelId: string, messageId: string, remindAt: Date | null) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      saveMessage(access, messageId, { remindAt }),
    );
  const list = (userId: string, query: Partial<SavedItemsQuery> = {}) =>
    Effect.flatMap(memberOf(userId), (member) =>
      listSavedItems(member, {
        status: query.status ?? "in_progress",
        remindersOnly: query.remindersOnly ?? false,
        limit: query.limit ?? 50,
        cursor: query.cursor,
      }),
    );
  const claim = () => claimDueSavedReminders(50, { onlyWorkspaceIds: [workspace.id] });
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  return {
    workspaceId: workspace.id,
    owner,
    ada,
    linus,
    add,
    generalId,
    memberOf,
    accessOf,
    send,
    save,
    list,
    claim,
  };
});

const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000);

describe("saved items", () => {
  it.live(
    "saves, lists, completes, archives, reschedules and unsaves one person's messages",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const message = yield* team.send(team.linus, team.generalId, "look at this");
          const saved = yield* team.save(team.ada, team.generalId, message, null);
          assert.strictEqual(saved.status, "in_progress");
          assert.strictEqual(saved.messageId, message);
          assert.strictEqual(saved.text, "look at this");
          assert.strictEqual(saved.channelName, "general");
          assert.strictEqual(saved.author?.name, "Linus");
          assert.isNull(saved.remindAt);
          assert.isFalse(saved.isDue);

          // A page shows the reader alone that they saved it.
          const forAda = yield* listMessagesBefore(yield* team.accessOf(team.ada, team.generalId), {
            before: undefined,
            limit: 10,
            by: "position",
          });
          assert.isTrue(forAda.messages.find((row) => row.id === message)?.isSaved);
          const forLinus = yield* listMessagesBefore(
            yield* team.accessOf(team.linus, team.generalId),
            { before: undefined, limit: 10, by: "position" },
          );
          assert.isFalse(forLinus.messages.find((row) => row.id === message)?.isSaved);

          const member = yield* team.memberOf(team.ada);
          const completed = yield* updateSavedItem(member, saved.id, { status: "completed" });
          assert.strictEqual(completed.status, "completed");
          let page = yield* team.list(team.ada);
          assert.lengthOf(page.items, 0);
          assert.deepStrictEqual(page.counts, {
            inProgress: 0,
            archived: 0,
            completed: 1,
            due: 0,
          });
          page = yield* team.list(team.ada, { status: "completed" });
          assert.deepStrictEqual(
            page.items.map((item) => item.id),
            [saved.id],
          );
          yield* updateSavedItem(member, saved.id, { status: "archived" });
          assert.strictEqual((yield* team.list(team.ada)).counts.archived, 1);

          const remindAt = inAnHour();
          const rescheduled = yield* updateSavedItem(member, saved.id, {
            status: "in_progress",
            remindAt,
          });
          assert.strictEqual(rescheduled.remindAt?.getTime(), remindAt.getTime());
          assert.deepStrictEqual(
            (yield* team.list(team.ada, { remindersOnly: true })).items.map((item) => item.id),
            [saved.id],
          );
          const cleared = yield* updateSavedItem(member, saved.id, { remindAt: null });
          assert.isNull(cleared.remindAt);

          // Saving again keeps the one item, back in progress.
          const again = yield* team.save(team.ada, team.generalId, message, remindAt);
          assert.strictEqual(again.id, saved.id);
          assert.strictEqual(again.remindAt?.getTime(), remindAt.getTime());

          assert.isTrue(
            yield* unsaveMessage(yield* team.accessOf(team.ada, team.generalId), message),
          );
          assert.isFalse(
            yield* unsaveMessage(yield* team.accessOf(team.ada, team.generalId), message),
          );
          assert.lengthOf((yield* team.list(team.ada)).items, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps each person's items their own",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const message = yield* team.send(team.linus, team.generalId, "mine to save");
          const saved = yield* team.save(team.ada, team.generalId, message, null);
          assert.lengthOf((yield* team.list(team.linus)).items, 0);
          const linus = yield* team.memberOf(team.linus);
          const edit = yield* Effect.flip(
            updateSavedItem(linus, saved.id, { status: "completed" }),
          );
          assert.isTrue(Predicate.isTagged(edit, "SavedItemNotFound"));
          const removal = yield* Effect.flip(deleteSavedItem(linus, saved.id));
          assert.isTrue(Predicate.isTagged(removal, "SavedItemNotFound"));
          assert.isFalse(
            yield* unsaveMessage(yield* team.accessOf(team.linus, team.generalId), message),
          );
          assert.lengthOf((yield* team.list(team.ada)).items, 1);
          yield* deleteSavedItem(yield* team.memberOf(team.ada), saved.id);
          assert.lengthOf((yield* team.list(team.ada)).items, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "hides an item out of reach at once (left channel, deleted message) and refuses to save one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const secret = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "secret",
            visibility: "private",
          });
          yield* addChannelMember(yield* team.accessOf(team.owner, secret.id), team.ada);
          const inSecret = yield* team.send(team.owner, secret.id, "private plans");
          const saved = yield* team.save(team.ada, secret.id, inSecret, inAnHour());
          yield* makeDue(saved.id);
          assert.strictEqual(
            (yield* countDueSavedItems(yield* team.memberOf(team.ada))).dueCount,
            1,
          );

          yield* removeChannelMember(yield* team.accessOf(team.owner, secret.id), team.ada);
          const page = yield* team.list(team.ada);
          assert.lengthOf(page.items, 0);
          assert.strictEqual(page.counts.inProgress, 0);
          assert.deepStrictEqual(yield* countDueSavedItems(yield* team.memberOf(team.ada)), {
            dueCount: 0,
            inProgressCount: 0,
          });
          const edit = yield* Effect.flip(
            updateSavedItem(yield* team.memberOf(team.ada), saved.id, { status: "completed" }),
          );
          assert.isTrue(Predicate.isTagged(edit, "SavedItemNotFound"));
          // Its reminder is claimed, never delivered.
          const claimed = yield* team.claim();
          assert.deepStrictEqual(
            claimed.map((reminder) => [reminder.savedItemId, reminder.deliverable]),
            [[saved.id, false]],
          );
          // Added back, the item is there again.
          yield* addChannelMember(yield* team.accessOf(team.owner, secret.id), team.ada);
          assert.lengthOf((yield* team.list(team.ada)).items, 1);

          // A deleted message drops out, and cannot be saved.
          const doomed = yield* team.send(team.ada, team.generalId, "oops");
          yield* team.save(team.ada, team.generalId, doomed, null);
          yield* deleteMessage(yield* team.accessOf(team.ada, team.generalId), {
            messageId: doomed,
          });
          assert.lengthOf((yield* team.list(team.ada)).items, 1);
          const refused = yield* Effect.flip(team.save(team.ada, team.generalId, doomed, null));
          assert.isTrue(Predicate.isTagged(refused, "SavedMessageNotFound"));
          const notAnId = yield* Effect.flip(team.save(team.ada, team.generalId, "x", null));
          assert.isTrue(Predicate.isTagged(notAnId, "SavedMessageNotFound"));
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a reminder in the past or too far ahead, by Postgres' clock",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const message = yield* team.send(team.ada, team.generalId, "later");
          const past = yield* Effect.flip(
            team.save(team.ada, team.generalId, message, new Date(Date.now() - 10 * 60 * 1000)),
          );
          assert.isTrue(Predicate.isTagged(past, "SavedReminderRefused"));
          assert.strictEqual("reason" in past ? past.reason : null, "in-the-past");
          const far = yield* Effect.flip(
            team.save(
              team.ada,
              team.generalId,
              message,
              new Date(Date.now() + 400 * 24 * 60 * 60 * 1000),
            ),
          );
          assert.isTrue(Predicate.isTagged(far, "SavedReminderRefused"));
          assert.strictEqual("reason" in far ? far.reason : null, "too-far");
          // Just past is fine: it fires at the next sweep.
          const justPast = yield* team.save(
            team.ada,
            team.generalId,
            message,
            new Date(Date.now() - 5_000),
          );
          assert.isTrue(justPast.isDue);
        }),
      ),
    timeout,
  );

  it.live(
    "orders due reminders first, then upcoming ones, then the rest, and pages with a cursor",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ids: Record<string, string> = {};
          for (const name of ["plain", "upcoming", "dueOld", "dueNew"]) {
            const message = yield* team.send(team.linus, team.generalId, name);
            const saved = yield* team.save(
              team.ada,
              team.generalId,
              message,
              name === "plain" ? null : inAnHour(),
            );
            ids[name] = saved.id;
          }
          yield* makeDue(ids["dueOld"] ?? "", 30);
          yield* makeDue(ids["dueNew"] ?? "", 5);
          const expected = [ids["dueOld"], ids["dueNew"], ids["upcoming"], ids["plain"]];
          const whole = yield* team.list(team.ada);
          assert.deepStrictEqual(
            whole.items.map((item) => item.id),
            expected,
          );
          assert.deepStrictEqual(
            whole.items.map((item) => item.isDue),
            [true, true, false, false],
          );
          assert.strictEqual(whole.counts.due, 2);
          const seen: Array<string> = [];
          let cursor: SavedItemsCursor | undefined = undefined;
          for (;;) {
            const page: SavedItemsPage = yield* team.list(team.ada, { limit: 1, cursor });
            seen.push(...page.items.map((item) => item.id));
            if (page.nextCursor === null) {
              break;
            }
            cursor = page.nextCursor;
          }
          assert.deepStrictEqual(seen, expected);

          // Completed and archived lists sort strictly by most recently updated,
          // even when an older completed item still holds an earlier remind_at.
          const member = yield* team.memberOf(team.ada);
          const dueOldId = ids["dueOld"] ?? "";
          const plainId = ids["plain"] ?? "";
          yield* updateSavedItem(member, dueOldId, { status: "completed" });
          yield* Effect.sleep("15 millis");
          yield* updateSavedItem(member, plainId, { status: "completed" });
          const completed = yield* team.list(team.ada, { status: "completed" });
          assert.deepStrictEqual(
            completed.items.map((item) => item.id),
            [plainId, dueOldId],
          );
          const completedPaged: Array<string> = [];
          let completedCursor: SavedItemsCursor | undefined = undefined;
          for (;;) {
            const page: SavedItemsPage = yield* team.list(team.ada, {
              status: "completed",
              limit: 1,
              cursor: completedCursor,
            });
            completedPaged.push(...page.items.map((item) => item.id));
            if (page.nextCursor === null) {
              break;
            }
            completedCursor = page.nextCursor;
          }
          assert.deepStrictEqual(completedPaged, [plainId, dueOldId]);
        }),
      ),
    timeout,
  );

  it.live(
    "claims each due reminder once by Postgres' clock, only while in progress, and again once rescheduled",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const first = yield* team.send(team.linus, team.generalId, "first");
          const second = yield* team.send(team.linus, team.generalId, "second");
          const due = yield* team.save(team.ada, team.generalId, first, inAnHour());
          const done = yield* team.save(team.ada, team.generalId, second, inAnHour());
          yield* makeDue(due.id);
          yield* makeDue(done.id);
          // Not yet due: nothing.
          const notYet = yield* team.send(team.linus, team.generalId, "not yet");
          yield* team.save(team.ada, team.generalId, notYet, inAnHour());
          const member = yield* team.memberOf(team.ada);
          yield* updateSavedItem(member, done.id, { status: "completed" });

          // Two sweeps at once never claim one reminder twice.
          const [left, right] = yield* Effect.all([team.claim(), team.claim()], {
            concurrency: 2,
          });
          const claimed = [...left, ...right];
          assert.deepStrictEqual(
            claimed.map((reminder) => [reminder.savedItemId, reminder.deliverable]),
            [[due.id, true]],
          );
          assert.strictEqual(claimed[0]?.dueCount, 1);
          assert.strictEqual(claimed[0]?.userId, team.ada);
          assert.lengthOf(yield* team.claim(), 0);
          const read = (yield* team.list(team.ada)).items.find((item) => item.id === due.id);
          assert.isNotNull(read?.remindedAt);
          assert.isTrue(read?.isDue);

          // A new reminder fires again.
          yield* updateSavedItem(member, due.id, { remindAt: inAnHour() });
          yield* makeDue(due.id);
          assert.lengthOf(yield* team.claim(), 1);
        }),
      ),
    timeout,
  );

  it.live(
    "reads a reminder's push recipient again, and none once out of reach",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const guest = yield* team.add("Guest", "guest");
          const eng = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "eng",
            visibility: "public",
          });
          yield* addChannelMember(yield* team.accessOf(team.owner, eng.id), guest);
          const message = yield* team.send(team.owner, eng.id, "remember me");
          const saved = yield* team.save(guest, eng.id, message, inAnHour());
          yield* makeDue(saved.id);
          const claimed = yield* team.claim();
          const remindedAt = claimed[0]?.remindedAt ?? "2026-12-21T00:00:00.000000Z";
          const job = {
            workspaceId: team.workspaceId,
            userId: guest,
            savedItemId: saved.id,
            channelId: eng.id,
            messageId: message,
            remindedAt,
          };
          // No device: nobody to push to, though in reach.
          assert.isUndefined(yield* readPushRecipientForSavedReminder(job));
          // Someone else's id never reads it.
          assert.isUndefined(
            yield* readPushRecipientForSavedReminder({ ...job, userId: team.linus }),
          );
          // A guest whose access ended is out of reach, as is a completed item.
          yield* endGuestAccessForTests({ workspaceId: team.workspaceId, userId: guest });
          assert.isUndefined(yield* readPushRecipientForSavedReminder(job));
        }),
      ),
    timeout,
  );
});

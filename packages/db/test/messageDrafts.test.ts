import { assert, describe, it } from "@effect/vitest";
import { maxMessageDrafts } from "@zeke/shared/messageDraftRules";
import { sql } from "drizzle-orm";
import { Deferred, Effect, Fiber, Predicate } from "effect";
import {
  addChannelMember,
  createChannel,
  createWorkspace,
  deleteMessage,
  deleteMessageDraft,
  findChannelAccess,
  findWorkspaceMember,
  leaveWorkspace,
  listChannelsOf,
  listMessageDrafts,
  type MessageDraftToSave,
  removeChannelMember,
  removeWorkspaceMember,
  saveMessageDraft,
  sendMessage,
  startConversation,
  sweepMessageDrafts,
} from "../src/index.ts";
import { Database, drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import { deletedThreadDraftsStatement, endedDraftKeptDays } from "../src/messageDrafts.ts";
import {
  addWorkspaceMemberForTests,
  ageEndedMessageDraftsForTests,
  insertMessagesForTests,
  messageDraftRowsForTests,
  setChannelArchivedForTests,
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
 * Drafts against the real local Postgres: one per person and box, the last
 * save winning, a sent or deleted one never coming back whatever the order
 * its requests arrive in, who may keep one where, the limit, and the sweep.
 *
 * A "device" is only the ids it uses: the server knows nothing else of one.
 */

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string) =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({
        workspaceId: workspace.id,
        userId,
        role: "member",
      });
      return userId;
    });
  const ada = yield* add("Ada");
  const linus = yield* add("Linus");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const save = (
    userId: string,
    channelId: string,
    draftId: string,
    text: string,
    more: Partial<MessageDraftToSave> = {},
  ) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      saveMessageDraft(access, { draftId, text, parentMessageId: null, picked: [], ...more }),
    );
  const send = (
    userId: string,
    channelId: string,
    text: string,
    options: {
      readonly draftId?: string;
      readonly parentMessageId?: string;
      readonly clientMessageId?: string;
    } = {},
  ) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      sendMessage(access, {
        clientMessageId: options.clientMessageId ?? crypto.randomUUID(),
        text,
        reply:
          options.parentMessageId === undefined
            ? null
            : { parentMessageId: options.parentMessageId, alsoInChannel: false },
        draftId: options.draftId,
      }),
    );
  const list = (userId: string) => Effect.flatMap(memberOf(userId), listMessageDrafts);
  const textsOf = (userId: string) =>
    Effect.map(list(userId), (drafts) => drafts.map((draft) => draft.text));
  const remove = (userId: string, draftId: string) =>
    Effect.flatMap(memberOf(userId), (member) => deleteMessageDraft(member, draftId));
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  const channelNamed = (name: string) =>
    Effect.map(
      Effect.flatMap(memberOf(ada), (member) =>
        createChannel(member, { name, visibility: "private" }),
      ),
      (channel) => channel.id,
    );
  return {
    workspaceId: workspace.id,
    owner,
    ada,
    linus,
    generalId,
    memberOf,
    accessOf,
    save,
    send,
    list,
    textsOf,
    remove,
    channelNamed,
  };
});

const newId = () => crypto.randomUUID();

const refusedIn = <A, E, R>(saving: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(saving), (failure) =>
    assert.isTrue(Predicate.isTagged(failure, "MessageDraftPlaceNotWritable")),
  );

describe("a draft's box", () => {
  it.live(
    "keeps one draft per person and box, the last save winning, listed last saved first",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = (yield* team.send(team.linus, team.generalId, "a thread")).message.id;
          const inChannel = newId();
          const inThread = newId();
          const picked = [
            { userId: team.linus, name: "Linus" },
            { userId: newId(), name: "Sam", slack: true as const },
          ];
          yield* team.save(team.ada, team.generalId, inChannel, "hello @Linus", { picked });
          yield* team.save(team.ada, team.generalId, inThread, "a reply", {
            parentMessageId: parent,
          });
          const both = yield* team.list(team.ada);
          assert.deepStrictEqual(
            both.map((draft) => [draft.id, draft.text, draft.parentMessageId, draft.picked]),
            [
              [inThread, "a reply", parent, []],
              [inChannel, "hello @Linus", null, picked],
            ],
          );
          assert.strictEqual(both[0]?.channelName, "general");
          // Another person sees none of it, and may use the same id.
          assert.lengthOf(yield* team.list(team.linus), 0);
          yield* team.save(team.linus, team.generalId, inChannel, "mine");
          assert.deepStrictEqual(yield* team.textsOf(team.linus), ["mine"]);

          // The other device goes on with the same draft, then one begins its own.
          const at = yield* team.save(team.ada, team.generalId, inChannel, "hello from the phone");
          const again = (yield* team.list(team.ada))[0];
          assert.strictEqual(again?.updatedAt.getTime(), at?.getTime());
          assert.deepStrictEqual(again?.picked, []);
          yield* team.save(team.ada, team.generalId, newId(), "typed apart");
          assert.deepStrictEqual(yield* team.textsOf(team.ada), ["typed apart", "a reply"]);
          // The draft it replaced was never sent, so its next save takes the box back.
          yield* team.save(team.ada, team.generalId, inChannel, "still typing");
          assert.deepStrictEqual(yield* team.textsOf(team.ada), ["still typing", "a reply"]);
        }),
      ),
    timeout,
  );

  it.live(
    "holds one draft when two devices save different ones into it at once",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* Effect.all(
            Array.from({ length: 6 }, (_, index) =>
              team.save(team.ada, team.generalId, newId(), `device ${index}`),
            ),
            { concurrency: "unbounded" },
          );
          assert.lengthOf(yield* team.list(team.ada), 1);
        }),
      ),
    timeout,
  );
});

describe("a sent draft", () => {
  it.live(
    "never comes back, whichever of its save and its send arrives first",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          // Save, send, then the save again: a retry, or another device offline for days.
          const first = newId();
          yield* team.save(team.ada, team.generalId, first, "hello");
          yield* team.send(team.ada, team.generalId, "hello", { draftId: first });
          assert.lengthOf(yield* team.list(team.ada), 0);
          assert.isNull(yield* team.save(team.ada, team.generalId, first, "hell"));
          assert.isNull(yield* team.save(team.ada, team.generalId, first, "hello and more"));
          assert.lengthOf(yield* team.list(team.ada), 0);

          // The send overtakes the only save the server ever hears of.
          const second = newId();
          yield* team.send(team.ada, team.generalId, "quick", { draftId: second });
          assert.isNull(yield* team.save(team.ada, team.generalId, second, "quick"));
          assert.lengthOf(yield* team.list(team.ada), 0);

          // Nothing of either is kept but that its id is over.
          for (const row of yield* messageDraftRowsForTests(team.workspaceId)) {
            assert.isNotNull(row.endedAt);
            assert.deepStrictEqual(
              [row.text, row.channelId, row.parentMessageId, row.picked],
              ["", null, null, []],
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "never comes back when its saves and its send run at the same moment",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          for (let round = 0; round < 8; round += 1) {
            const draftId = newId();
            const save = (text: string) => team.save(team.ada, team.generalId, draftId, text);
            const send = team.send(team.ada, team.generalId, "hello", { draftId });
            yield* Effect.all(
              round % 2 === 0 ? [save("h"), send, save("hello")] : [send, save("h"), save("hello")],
              { concurrency: "unbounded" },
            );
            assert.lengthOf(yield* team.list(team.ada), 0);
          }
        }),
      ),
    timeout * 3,
  );

  it.live(
    "leaves the words typed after it, or apart from it, whatever the order",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          // The next draft's save overtakes the send of the one before.
          const sent = newId();
          const next = newId();
          yield* team.save(team.ada, team.generalId, sent, "hello");
          yield* team.save(team.ada, team.generalId, next, "and another thing");
          yield* team.send(team.ada, team.generalId, "hello", { draftId: sent });
          assert.isNull(yield* team.save(team.ada, team.generalId, sent, "hello"));
          assert.deepStrictEqual(yield* team.textsOf(team.ada), ["and another thing"]);

          // An app that knows no drafts sends without naming one.
          yield* team.send(team.ada, team.generalId, "from an older app");
          assert.deepStrictEqual(yield* team.textsOf(team.ada), ["and another thing"]);
        }),
      ),
    timeout,
  );

  it.live(
    "ends only with its message: a refused send keeps it, a retry changes nothing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const draftId = newId();
          yield* team.save(team.ada, team.generalId, draftId, "to nobody");
          const refused = yield* Effect.flip(
            team.send(team.ada, team.generalId, "to nobody", {
              draftId,
              parentMessageId: newId(),
            }),
          );
          assert.isTrue(Predicate.isTagged(refused, "ParentMessageNotFound"));
          assert.deepStrictEqual(yield* team.textsOf(team.ada), ["to nobody"]);

          const clientMessageId = newId();
          const sent = yield* team.send(team.ada, team.generalId, "to all", {
            draftId,
            clientMessageId,
          });
          yield* team.save(team.ada, team.generalId, newId(), "next");
          const retried = yield* team.send(team.ada, team.generalId, "to all", {
            draftId,
            clientMessageId,
          });
          assert.strictEqual(retried.message.id, sent.message.id);
          // A first try that an older server took without its draft: the retry ends it.
          const olderId = newId();
          const olderDraft = newId();
          yield* team.send(team.ada, team.generalId, "old", {
            clientMessageId: olderId,
            parentMessageId: sent.message.id,
          });
          yield* team.save(team.ada, team.generalId, olderDraft, "old", {
            parentMessageId: sent.message.id,
          });
          yield* team.send(team.ada, team.generalId, "old", {
            clientMessageId: olderId,
            draftId: olderDraft,
          });
          assert.deepStrictEqual(yield* team.textsOf(team.ada), ["next"]);

          // Two devices that send one draft with different words lose neither message.
          const other = yield* team.send(team.ada, team.generalId, "to everyone", { draftId });
          assert.isTrue(other.inserted);
          assert.strictEqual(other.message.text, "to everyone");
        }),
      ),
    timeout,
  );
});

describe("a deleted draft", () => {
  it.live(
    "is over for good too, also one no save had named yet, and only for its writer",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const draftId = newId();
          yield* team.save(team.ada, team.generalId, draftId, "never mind");
          yield* team.remove(team.linus, draftId);
          assert.deepStrictEqual(yield* team.textsOf(team.ada), ["never mind"]);
          yield* team.remove(team.ada, draftId);
          yield* team.remove(team.ada, draftId);
          assert.isNull(yield* team.save(team.ada, team.generalId, draftId, "never mind"));
          const unseen = newId();
          yield* team.remove(team.ada, unseen);
          assert.isNull(yield* team.save(team.ada, team.generalId, unseen, "late"));
          assert.lengthOf(yield* team.list(team.ada), 0);
        }),
      ),
    timeout,
  );
});

describe("where a draft may be", () => {
  it.live(
    "hides a draft while its writer is out of the channel or it is archived, and shows it again",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const plans = yield* team.channelNamed("plans");
          yield* addChannelMember(yield* team.accessOf(team.ada, plans), team.linus);
          const draftId = newId();
          yield* team.save(team.linus, plans, draftId, "kept");

          yield* removeChannelMember(yield* team.accessOf(team.ada, plans), team.linus);
          assert.lengthOf(yield* team.list(team.linus), 0);
          yield* addChannelMember(yield* team.accessOf(team.ada, plans), team.linus);
          assert.deepStrictEqual(yield* team.textsOf(team.linus), ["kept"]);

          const archive = (archivedAt: Date | null) =>
            setChannelArchivedForTests({
              workspaceId: team.workspaceId,
              channelId: plans,
              archivedAt,
            });
          yield* archive(new Date());
          assert.lengthOf(yield* team.list(team.linus), 0);
          yield* refusedIn(team.save(team.linus, plans, draftId, "more"));
          yield* archive(null);
          assert.deepStrictEqual(yield* team.textsOf(team.linus), ["kept"]);

          // Out of the channel, a draft can still be deleted.
          yield* removeChannelMember(yield* team.accessOf(team.ada, plans), team.linus);
          yield* team.remove(team.linus, draftId);
          yield* addChannelMember(yield* team.accessOf(team.ada, plans), team.linus);
          assert.lengthOf(yield* team.list(team.linus), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a public channel only viewed, another channel's thread, a reply and no message",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const open = yield* createChannel(yield* team.memberOf(team.ada), {
            name: "open",
            visibility: "public",
          });
          yield* refusedIn(team.save(team.linus, open.id, newId(), "not joined"));
          const elsewhere = (yield* team.send(team.ada, open.id, "a parent")).message.id;
          const parent = (yield* team.send(team.ada, team.generalId, "a parent")).message.id;
          const reply = (yield* team.send(team.ada, team.generalId, "a reply", {
            parentMessageId: parent,
          })).message.id;
          for (const parentMessageId of [elsewhere, reply, newId()]) {
            yield* refusedIn(
              team.save(team.ada, team.generalId, newId(), "x", { parentMessageId }),
            );
          }
          assert.lengthOf(yield* messageDraftRowsForTests(team.workspaceId), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps a one-to-one's draft hidden while the other person is gone, never a group's or notes'",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ada = yield* team.memberOf(team.ada);
          const idOf = (userIds: ReadonlyArray<string>) =>
            Effect.map(startConversation(ada, userIds), (started) => started.conversation.id);
          const direct = yield* idOf([team.linus]);
          const group = yield* idOf([team.linus, team.owner]);
          const notes = yield* idOf([]);
          yield* team.save(team.ada, notes, newId(), "to me");
          yield* team.save(team.ada, group, newId(), "to both");
          yield* team.save(team.ada, direct, newId(), "to Linus");
          assert.deepStrictEqual(yield* team.textsOf(team.ada), ["to Linus", "to both", "to me"]);

          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), team.linus);
          assert.deepStrictEqual(yield* team.textsOf(team.ada), ["to both", "to me"]);
          yield* refusedIn(team.save(team.ada, direct, newId(), "still there?"));
          yield* addWorkspaceMemberForTests({
            workspaceId: team.workspaceId,
            userId: team.linus,
            role: "member",
          });
          assert.deepStrictEqual(yield* team.textsOf(team.ada), ["to Linus", "to both", "to me"]);
        }),
      ),
    timeout,
  );

  it.live(
    "goes with its writer's membership, and does not come back when they rejoin",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.save(team.linus, team.generalId, newId(), "gone with me");
          yield* leaveWorkspace(yield* team.memberOf(team.linus));
          assert.lengthOf(yield* messageDraftRowsForTests(team.workspaceId), 0);
          yield* addWorkspaceMemberForTests({
            workspaceId: team.workspaceId,
            userId: team.linus,
            role: "member",
          });
          assert.lengthOf(yield* team.list(team.linus), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "goes with a deleted parent, but not while its thread lives on",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const lone = (yield* team.send(team.ada, team.generalId, "alone")).message.id;
          const answered = (yield* team.send(team.ada, team.generalId, "answered")).message.id;
          yield* team.send(team.linus, team.generalId, "an answer", { parentMessageId: answered });
          yield* team.save(team.ada, team.generalId, newId(), "to nothing", {
            parentMessageId: lone,
          });
          yield* team.save(team.ada, team.generalId, newId(), "to a thread", {
            parentMessageId: answered,
          });
          const access = yield* team.accessOf(team.ada, team.generalId);
          yield* deleteMessage(access, { messageId: lone });
          yield* deleteMessage(access, { messageId: answered });
          assert.deepStrictEqual(yield* team.textsOf(team.ada), ["to a thread"]);
          yield* sweepMessageDrafts({ onlyWorkspaceIds: [team.workspaceId] });
          const rows = yield* messageDraftRowsForTests(team.workspaceId);
          assert.deepStrictEqual(
            rows.map((row) => row.text),
            ["to a thread"],
          );
        }),
      ),
    timeout,
  );
});

describe("the limit of drafts", () => {
  it.live(
    "holds under saves at the same moment, and never stops one that has its box",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parents = yield* Effect.forEach(
            Array.from({ length: maxMessageDrafts + 5 }, (_, index) => `parent ${index}`),
            (text) =>
              Effect.map(team.send(team.ada, team.generalId, text), (sent) => sent.message.id),
          );
          const saveTo = (parentMessageId: string) =>
            team.save(team.ada, team.generalId, newId(), "one of many", { parentMessageId });
          // One place left, and six saves for it at once.
          yield* Effect.forEach(parents.slice(0, maxMessageDrafts - 1), saveTo);
          const tries = yield* Effect.forEach(
            parents.slice(maxMessageDrafts - 1),
            (parentMessageId) => Effect.result(saveTo(parentMessageId)),
            { concurrency: "unbounded" },
          );
          const refused = tries.flatMap((tried) =>
            Predicate.isTagged(tried, "Failure") ? [tried.failure] : [],
          );
          assert.lengthOf(refused, 5);
          for (const failure of refused) {
            assert.isTrue(Predicate.isTagged(failure, "MessageDraftLimitExceeded"));
          }
          const drafts = yield* team.list(team.ada);
          assert.lengthOf(drafts, maxMessageDrafts);

          const [kept] = drafts;
          if (kept === undefined) {
            return assert.fail("There is a draft.");
          }
          const box = { parentMessageId: kept.parentMessageId };
          yield* team.save(team.ada, team.generalId, kept.id, "changed", box);
          const instead = newId();
          yield* team.save(team.ada, team.generalId, instead, "another instead", box);
          // One deleted makes room for one.
          yield* team.remove(team.ada, instead);
          yield* team.save(team.ada, team.generalId, newId(), "in the channel");
          return assert.lengthOf(yield* team.list(team.ada), maxMessageDrafts);
        }),
      ),
    timeout * 3,
  );
});

describe("the limit of drafts out of sight", () => {
  it.live(
    "counts the drafts of an archived channel, so archiving never makes room for more",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const old = yield* team.channelNamed("old");
          const parents = yield* Effect.forEach(
            Array.from({ length: maxMessageDrafts }, (_, index) => `parent ${index}`),
            (text) => Effect.map(team.send(team.ada, old, text), (sent) => sent.message.id),
          );
          yield* Effect.forEach(parents, (parentMessageId) =>
            team.save(team.ada, old, newId(), "one of many", { parentMessageId }),
          );
          yield* setChannelArchivedForTests({
            workspaceId: team.workspaceId,
            channelId: old,
            archivedAt: new Date(),
          });
          assert.lengthOf(yield* team.list(team.ada), 0);
          const refused = yield* Effect.flip(
            team.save(team.ada, team.generalId, newId(), "one more"),
          );
          assert.isTrue(Predicate.isTagged(refused, "MessageDraftLimitExceeded"));
        }),
      ),
    timeout * 3,
  );
});

describe("a draft's one box", () => {
  it.live(
    "is where it was begun: a save, an empty one or a send of another box never touches it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const other = yield* team.channelNamed("other");
          const parent = (yield* team.send(team.ada, team.generalId, "a thread")).message.id;
          const here = newId();
          yield* team.save(team.ada, team.generalId, here, "here");
          yield* team.save(team.ada, team.generalId, newId(), "in the thread", {
            parentMessageId: parent,
          });
          yield* team.save(team.ada, other, newId(), "there");
          const all = ["there", "in the thread", "here"];
          for (const text of ["moved", " "]) {
            for (const saving of [
              team.save(team.ada, other, here, text),
              team.save(team.ada, team.generalId, here, text, { parentMessageId: parent }),
            ]) {
              const refused = yield* Effect.flip(saving);
              assert.isTrue(Predicate.isTagged(refused, "MessageDraftInOtherBox"));
              assert.deepStrictEqual(yield* team.textsOf(team.ada), all);
            }
          }

          const clientMessageId = newId();
          const elsewhere = { draftId: here, clientMessageId };
          const inThread = { draftId: here, parentMessageId: parent };
          const sent = [
            yield* team.send(team.ada, other, "not from here", elsewhere),
            yield* team.send(team.ada, other, "not from here", elsewhere),
            yield* team.send(team.ada, team.generalId, "a reply", inThread),
          ];
          for (const { draftEnded } of sent) {
            assert.isFalse(draftEnded);
          }
          assert.deepStrictEqual(yield* team.textsOf(team.ada), all);

          // A repeat is judged by the message saved, whatever thread it names itself.
          const again = newId();
          const reply = yield* team.send(team.ada, team.generalId, "in", {
            clientMessageId: again,
            parentMessageId: parent,
          });
          const repeated = yield* team.send(team.ada, team.generalId, "in", {
            clientMessageId: again,
            draftId: here,
          });
          assert.deepStrictEqual(
            [repeated.message.id, repeated.draftEnded],
            [reply.message.id, false],
          );
          assert.deepStrictEqual(yield* team.textsOf(team.ada), all);

          const own = yield* team.send(team.ada, team.generalId, "from here", { draftId: here });
          assert.isTrue(own.draftEnded);
          assert.deepStrictEqual(yield* team.textsOf(team.ada), ["there", "in the thread"]);
        }),
      ),
    timeout,
  );
});

describe("a save while its conversation is deleted", () => {
  it.live(
    "waits its turn instead of deadlocking, and is refused",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const doomed = yield* team.channelNamed("doomed");
          yield* team.save(team.ada, doomed, newId(), "first");
          const access = yield* team.accessOf(team.ada, doomed);
          const drizzle = drizzleOf(yield* Database);
          const holding = yield* Deferred.make<number>();
          const release = yield* Deferred.make<void>();
          // As the removal of a Slack DM does: the channel's lock first, its rows after.
          const removal = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              const { rows } = yield* tx.execute<{ readonly pid: number }>(
                sql`select pg_backend_pid()::int as pid from channels
                  where id = ${doomed}::uuid for update`,
              );
              yield* Deferred.succeed(holding, rows[0]?.pid ?? 0);
              yield* Deferred.await(release);
              yield* tx.execute(sql`delete from channels where id = ${doomed}::uuid`);
            }).pipe(Effect.mapError(toDatabaseError)),
          ).pipe(Effect.forkChild);
          const holder = yield* Deferred.await(holding);
          const saving = yield* saveMessageDraft(access, {
            draftId: newId(),
            text: "in its place",
            parentMessageId: null,
            picked: [],
          }).pipe(Effect.forkChild);
          const isWaiting = drizzle
            .execute(
              sql`select 1 from pg_stat_activity
                where ${holder}::int = any(pg_blocking_pids(pid))`,
            )
            .pipe(Effect.map(({ rows }) => rows.length > 0));
          let waits = yield* isWaiting;
          for (let tries = 0; !waits && tries < 500; tries += 1) {
            yield* Effect.sleep("10 millis");
            waits = yield* isWaiting;
          }
          assert.isTrue(waits);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(removal);
          const refused = yield* Effect.flip(Fiber.join(saving));
          assert.isTrue(Predicate.isTagged(refused, "MessageDraftPlaceNotWritable"));
          assert.lengthOf(yield* messageDraftRowsForTests(team.workspaceId), 0);
        }),
      ),
    timeout,
  );
});

describe("the draft sweep", () => {
  it.live(
    "takes a batch at a time and says while more is left",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          for (let count = 0; count < 5; count += 1) {
            yield* team.remove(team.ada, newId());
          }
          yield* ageEndedMessageDraftsForTests(team.workspaceId, endedDraftKeptDays + 1);
          const batch = sweepMessageDrafts({ onlyWorkspaceIds: [team.workspaceId], limit: 2 });
          assert.deepStrictEqual([yield* batch, yield* batch, yield* batch], [true, true, false]);
          assert.lengthOf(yield* messageDraftRowsForTests(team.workspaceId), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "looks for drafts of deleted threads from the drafts, never through every message",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.ada,
            count: 10_000,
          });
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(
            sql`insert into message_drafts (workspace_id, user_id, id, channel_id, parent_message_id, text, updated_at)
              select workspace_id, ${team.ada}, gen_random_uuid(), channel_id, id, 'a reply', now()
              from messages where channel_id = ${team.generalId}::uuid order by sequence limit 300`,
          );
          yield* analyzePlanDatabase;
          const { rows } = yield* drizzle.execute(
            sql`explain (analyze, format json) ${deletedThreadDraftsStatement(1_000)}`,
          );
          const [
            {
              "QUERY PLAN": [explained],
            },
          ] = decodeExplained(rows);
          const reads = planNodes(explained.Plan).filter(
            (node) => node["Relation Name"] === "messages",
          );
          assert.isNotEmpty(reads);
          for (const read of reads) {
            assert.include(read["Node Type"], "Index");
            assert.isAtMost(rowsVisited(read), 300);
          }
        }),
      ),
    planTestTimeout,
  );

  it.live(
    "forgets an ended draft only once it is old, and never a live one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sweep = sweepMessageDrafts({ onlyWorkspaceIds: [team.workspaceId] });
          const sent = newId();
          yield* team.send(team.ada, team.generalId, "hello", { draftId: sent });
          yield* team.save(team.ada, team.generalId, newId(), "live");
          yield* ageEndedMessageDraftsForTests(team.workspaceId, endedDraftKeptDays - 1);
          yield* sweep;
          assert.isNull(yield* team.save(team.ada, team.generalId, sent, "hello"));
          yield* ageEndedMessageDraftsForTests(team.workspaceId, 2);
          yield* sweep;
          const rows = yield* messageDraftRowsForTests(team.workspaceId);
          assert.deepStrictEqual(
            rows.map((row) => row.text),
            ["live"],
          );
        }),
      ),
    timeout,
  );
});

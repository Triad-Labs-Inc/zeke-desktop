import { assert, describe, it } from "@effect/vitest";
import { type SQL, sql } from "drizzle-orm";
import { Effect, Option } from "effect";
import { channelAccessQuery } from "../src/channels.ts";
import { Database, drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  addConversationPeople,
  createChannel,
  createDoc,
  createDocInSpace,
  createSpace,
  createWorkspace,
  deleteDoc,
  deleteMessage,
  type DocAccess,
  findChannelAccess,
  findChannelAccesses,
  findDocAccess,
  findDocAccesses,
  findSpaceAccess,
  findWorkspaceMember,
  listChannelsOf,
  listMessagesBefore,
  NotAWorkspaceMember,
  postDocCard,
  projectDocBlocks,
  readWhiteboardCards,
  sendMessage,
  setWorkspaceMessageRetention,
  shareDoc,
  startConversation,
  type WhiteboardCardQuery,
} from "../src/index.ts";
import type { WorkspaceRole } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  ageMessagesForTests,
  endGuestAccessForTests,
  insertMessagesForTests,
} from "../src/testing.ts";
import {
  docCardsStatement,
  messageCardsStatement,
  whiteboardCardExcerptMaxLength,
} from "../src/whiteboardCards.ts";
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
 * What a whiteboard's cards show each person, against the real local
 * Postgres: the bulk checks decide exactly as the single ones for every
 * kind of person and target, and whatever someone may not see answers
 * `null` whichever reason it is.
 */

const send = (workspaceId: string, userId: string, channelId: string, text: string) =>
  Effect.gen(function* () {
    const member = yield* findWorkspaceMember({ workspaceId, userId });
    const access = yield* findChannelAccess(member, channelId);
    const sent = yield* sendMessage(access, {
      clientMessageId: crypto.randomUUID(),
      text,
      reply: null,
    });
    return sent.message.id;
  });

/** A workspace of `owner`'s with a doc and a message in each kind of place. */
const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const workspaceId = workspace.id;
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId, userId });
  const add = (name: string, role: WorkspaceRole) =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId, userId, role });
      return userId;
    });
  const admin = yield* add("Admin", "admin");
  const inside = yield* add("Inside", "member");
  const outside = yield* add("Outside", "member");
  const guest = yield* add("Guest", "guest");
  const ownerMember = yield* memberOf(owner);
  const generalId = (yield* listChannelsOf(ownerMember))[0]!.id;
  const closed = yield* createChannel(ownerMember, { name: "closed", visibility: "private" });
  const open = yield* createChannel(ownerMember, { name: "open", visibility: "public" });
  yield* addChannelMember(yield* findChannelAccess(ownerMember, closed.id), inside);
  const talk = (yield* startConversation(ownerMember, [inside])).conversation;

  const mine = yield* createDoc(ownerMember, { title: "Mine" });
  const withPerson = yield* createDoc(ownerMember, { title: "With a person" });
  yield* shareDoc(yield* findDocAccess(ownerMember, withPerson.id), {
    target: { kind: "user", userId: inside },
    role: "view",
  });
  const withChannel = yield* createDoc(ownerMember, { title: "With a channel" });
  yield* shareDoc(yield* findDocAccess(ownerMember, withChannel.id), {
    target: { kind: "channel", channelId: closed.id },
    role: "comment",
  });
  const space = yield* createSpace(ownerMember, {
    name: "Engineering",
    members: { userIds: [inside], role: "view" },
  });
  const inSpace = yield* createDocInSpace(yield* findSpaceAccess(ownerMember, space.space.id), {
    title: "Roadmap",
    kind: "slides",
  });
  const gone = yield* createDoc(ownerMember, { title: "Gone" });
  yield* deleteDoc(ownerMember, gone.id);

  const elsewhere = yield* createWorkspace({ name: "Elsewhere", userId: owner });
  const elsewhereMember = yield* findWorkspaceMember({ workspaceId: elsewhere.id, userId: owner });
  const elsewhereDoc = yield* createDoc(elsewhereMember, { title: "Elsewhere" });
  const elsewhereChannelId = (yield* listChannelsOf(elsewhereMember))[0]!.id;

  return {
    workspaceId,
    memberOf,
    people: { owner, admin, inside, outside, guest },
    elsewhere: { workspaceId: elsewhere.id, docId: elsewhereDoc.id, channelId: elsewhereChannelId },
    docIds: {
      mine: mine.id,
      withPerson: withPerson.id,
      withChannel: withChannel.id,
      inSpace: inSpace.doc.id,
      gone: gone.id,
    },
    channelIds: { general: generalId, closed: closed.id, open: open.id, talk: talk.id },
    send: (userId: string, channelId: string, text: string) =>
      send(workspaceId, userId, channelId, text),
  };
});

const neverIds = [crypto.randomUUID(), "", "not-a-uuid", "\u0000", "a".repeat(128)];

/** What an access says, without when it was read. */
const untimed = (access: DocAccess | undefined) =>
  access === undefined
    ? undefined
    : Object.entries(access).filter(([field]) => field !== "readAtMicros");

describe("the checks for many targets at once", () => {
  it.live(
    "decide exactly as the check for one, for every person and target",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const docIds = [...Object.values(team.docIds), team.elsewhere.docId, ...neverIds];
          const channelIds = [
            ...Object.values(team.channelIds),
            team.elsewhere.channelId,
            ...neverIds,
          ];
          const seen: Record<string, readonly [number, number]> = {};
          for (const [name, userId] of Object.entries(team.people)) {
            const member = yield* team.memberOf(userId);
            const docs = yield* findDocAccesses(member, docIds);
            for (const docId of docIds) {
              const one = Option.getOrUndefined(yield* Effect.option(findDocAccess(member, docId)));
              const many = docs.get(docId);
              assert.deepStrictEqual(untimed(many), untimed(one));
            }
            const channels = yield* findChannelAccesses(member, channelIds);
            for (const channelId of channelIds) {
              const one = Option.getOrUndefined(
                yield* Effect.option(findChannelAccess(member, channelId)),
              );
              assert.deepStrictEqual(channels.get(channelId), one);
            }
            seen[name] = [docs.size, channels.size];
          }
          assert.deepStrictEqual(seen, {
            owner: [4, 4],
            admin: [0, 2],
            inside: [3, 4],
            outside: [0, 2],
            guest: [0, 0],
          });
        }),
      ),
    timeout,
  );

  it.live(
    "refuse someone whose access to the workspace ended, and take an id in capitals",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const { guest, owner } = team.people;
          const member = yield* team.memberOf(guest);
          yield* endGuestAccessForTests({ workspaceId: team.workspaceId, userId: guest });
          for (const refused of [
            findDocAccesses(member, [team.docIds.mine]).pipe(Effect.flip),
            findChannelAccesses(member, [team.channelIds.general]).pipe(Effect.flip),
          ]) {
            assert.instanceOf(yield* refused, NotAWorkspaceMember);
          }
          const ownerMember = yield* team.memberOf(owner);
          const [card] = yield* readWhiteboardCards(ownerMember, [
            { kind: "doc", docId: team.docIds.mine.toUpperCase() },
          ]);
          assert.strictEqual(card?.kind === "doc" ? card.docId : null, team.docIds.mine);
        }),
      ),
    timeout,
  );
});

describe("a whiteboard's cards", () => {
  it.live(
    "show each person only what they may see now, in the order asked",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const { owner } = team.people;
          const { general, closed, open, talk } = team.channelIds;
          const inGeneral = yield* team.send(owner, general, "Hello everyone");
          const inClosed = yield* team.send(owner, closed, "Only us");
          const inOpen = yield* team.send(owner, open, "Come by");
          const inTalk = yield* team.send(owner, talk, "Between us");
          const elsewhere = yield* send(
            team.elsewhere.workspaceId,
            owner,
            team.elsewhere.channelId,
            "Another workspace",
          );
          const cards: ReadonlyArray<WhiteboardCardQuery> = [
            { kind: "message", channelId: general, messageId: inGeneral },
            { kind: "doc", docId: team.docIds.mine },
            { kind: "message", channelId: closed, messageId: inClosed },
            { kind: "doc", docId: team.docIds.withPerson },
            { kind: "message", channelId: open, messageId: inOpen },
            { kind: "doc", docId: team.docIds.withChannel },
            { kind: "message", channelId: talk, messageId: inTalk },
            { kind: "slides", docId: team.docIds.inSpace },
            // Never shown, to anyone.
            { kind: "doc", docId: team.docIds.gone },
            { kind: "doc", docId: team.elsewhere.docId },
            { kind: "message", channelId: team.elsewhere.channelId, messageId: elsewhere },
            // A message of another channel or workspace, named with one they read.
            { kind: "message", channelId: general, messageId: inClosed },
            { kind: "message", channelId: general, messageId: elsewhere },
            // A doc of another kind than the card says.
            { kind: "sheets", docId: team.docIds.inSpace },
            ...neverIds.flatMap((id): ReadonlyArray<WhiteboardCardQuery> => [
              { kind: "doc", docId: id },
              { kind: "message", channelId: general, messageId: id },
              { kind: "message", channelId: id, messageId: inGeneral },
            ]),
          ];
          const shown = (userId: string) =>
            Effect.gen(function* () {
              const answers = yield* readWhiteboardCards(yield* team.memberOf(userId), cards);
              assert.strictEqual(answers.length, cards.length);
              return answers.flatMap((card) =>
                card === null ? [] : [card.kind === "message" ? card.excerpt : card.title],
              );
            });
          assert.deepStrictEqual(yield* shown(owner), [
            "Hello everyone",
            "Mine",
            "Only us",
            "With a person",
            "Come by",
            "With a channel",
            "Between us",
            "Roadmap",
          ]);
          assert.deepStrictEqual(yield* shown(team.people.inside), [
            "Hello everyone",
            "Only us",
            "With a person",
            "Come by",
            "With a channel",
            "Between us",
            "Roadmap",
          ]);
          // An admin gets no more than any member.
          for (const person of [team.people.admin, team.people.outside]) {
            assert.deepStrictEqual(yield* shown(person), ["Hello everyone", "Come by"]);
          }
          assert.deepStrictEqual(yield* shown(team.people.guest), []);
        }),
      ),
    timeout,
  );

  it.live(
    "hide a deleted message and one past what its channel keeps",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const { owner } = team.people;
          const { general } = team.channelIds;
          const member = yield* team.memberOf(owner);
          const kept = yield* team.send(owner, general, "a".repeat(5_000));
          const deleted = yield* team.send(owner, general, "Deleted");
          const old = yield* team.send(owner, general, "Old");
          yield* deleteMessage(yield* findChannelAccess(member, general), {
            messageId: deleted,
          });
          yield* ageMessagesForTests({ days: 10, messageIds: [old] });
          const read = readWhiteboardCards(
            member,
            [kept, deleted, old].map((messageId) => ({
              kind: "message",
              channelId: general,
              messageId,
            })),
          );
          const [first, second, third] = yield* read;
          assert.isTrue(first?.kind === "message" && first.excerptCut);
          assert.strictEqual(
            first?.kind === "message" ? first.excerpt.length : 0,
            whiteboardCardExcerptMaxLength,
          );
          assert.isNull(second);
          assert.isNotNull(third);
          // No sweep has run: the row is still there, and still not shown.
          yield* setWorkspaceMessageRetention(member, "7d");
          assert.isNull((yield* read)[2]);
        }),
      ),
    timeout,
  );

  it.live(
    "hide a history line and a doc card posted among the messages",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const { owner, inside, outside } = team.people;
          const member = yield* team.memberOf(owner);
          const talk = yield* findChannelAccess(member, team.channelIds.talk);
          yield* team.send(owner, talk.channelId, "Hello");
          const larger = (yield* addConversationPeople(talk, [outside], "none")).conversation;
          const access = yield* findChannelAccess(member, larger.id);
          yield* postDocCard(access, {
            docId: team.docIds.mine,
            title: "Mine",
            role: "view",
          });
          yield* team.send(owner, larger.id, "Written");
          const { messages } = yield* listMessagesBefore(access, {
            before: undefined,
            limit: 50,
          });
          assert.deepStrictEqual(
            messages.map((message) => message.event?.kind ?? "text"),
            ["people-added", "doc-shared", "text"],
          );
          const cards = yield* readWhiteboardCards(
            yield* team.memberOf(inside),
            messages.map((message) => ({
              kind: "message",
              channelId: larger.id,
              messageId: message.id,
            })),
          );
          assert.deepStrictEqual(
            cards.map((card) => (card?.kind === "message" ? card.excerpt : null)),
            [null, null, "Written"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "preview the start of a doc's text or of the sheet asked for, and nothing of a deck's",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const member = yield* team.memberOf(team.people.owner);
          const project = (
            docId: string,
            kind: "doc" | "slides" | "sheets",
            texts: ReadonlyArray<readonly [string, string]>,
          ) =>
            projectDocBlocks({
              workspaceId: team.workspaceId,
              docId,
              kind,
              formatVersion: 1,
              blocks: texts.map(([blockId, text]) => ({ blockId, kind: "paragraph", text })),
              editedAt: new Date(),
            });
          yield* project(team.docIds.mine, "doc", [
            ["a", "Plan"],
            ["b", ""],
            ["c", "x".repeat(2_000)],
          ]);
          yield* project(team.docIds.inSpace, "slides", [["s1", "Intro\nNever say this aloud"]]);
          const { id: bookId } = yield* createDoc(member, { title: "Budget", kind: "sheets" });
          yield* project(bookId, "sheets", [
            ["s1", "Income"],
            ["s2", "Costs"],
          ]);
          const sheets = { kind: "sheets", docId: bookId } as const;
          const answers = yield* readWhiteboardCards(member, [
            { kind: "doc", docId: team.docIds.mine },
            sheets,
            { ...sheets, sheetId: "s2" },
            { ...sheets, sheetId: "gone" },
            // Not an id Postgres could be asked for: the whole workbook.
            { ...sheets, sheetId: "\u0000" },
            { kind: "doc", docId: team.docIds.withPerson },
          ]);
          assert.deepStrictEqual(
            answers.map((card) => (card === null || card.kind === "message" ? null : card.preview)),
            [`Plan\n${"x".repeat(795)}`, "Income\nCosts", "Costs", "", "Income\nCosts", ""],
          );
          // A deck's readable copy holds its speaker notes.
          const [deck] = yield* readWhiteboardCards(member, [
            { kind: "slides", docId: team.docIds.inSpace },
          ]);
          assert.deepInclude(deck, { kind: "slides", title: "Roadmap", preview: null });
        }),
      ),
    timeout,
  );
});

/** Asserts `table` is read, through indexes only, and no scan of it visits more than `most` rows. */
const assertReads = (
  explained: ReturnType<typeof decodeExplained>,
  table: string,
  most: number,
) => {
  const scans = planNodes(explained[0]["QUERY PLAN"][0].Plan).filter(
    (node) => node["Relation Name"] === table,
  );
  assert.isNotEmpty(scans);
  for (const scan of scans) {
    assert.notStrictEqual(scan["Node Type"], "Seq Scan", JSON.stringify(scan));
    assert.isAtMost(rowsVisited(scan), most, JSON.stringify(scan));
  }
};

const explain = (statement: SQL) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const result = yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* tx.execute(sql`set local enable_seqscan = off`);
        yield* tx.execute(sql`set local enable_bitmapscan = off`);
        yield* tx.execute(sql`set local enable_mergejoin = off`);
        return yield* tx.execute(sql`explain (analyze, format json) ${statement}`);
      }).pipe(Effect.mapError(toDatabaseError)),
    );
    return decodeExplained(result.rows);
  });

/** Enough cards in one batch to exercise bulk index lookups cleanly. */
const cardCount = 10;

describe("the card queries", () => {
  it.live(
    "read each doc's and sheet's own blocks through indexes",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const owner = yield* insertUser("Owner");
          const { id: workspaceId } = yield* createWorkspace({ name: "Cards", userId: owner });
          const member = yield* findWorkspaceMember({ workspaceId, userId: owner });
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(
            sql`insert into docs (workspace_id, owner_id, title, kind)
              select ${workspaceId}::uuid, ${owner}, 'Doc ' || n,
                case when n % 2 = 0 then 'sheets' else 'doc' end
              from generate_series(1, 2000) as n`,
          );
          // Enough blocks per doc that scanning all blocks loses to the composite index.
          yield* drizzle.execute(
            sql`insert into doc_blocks (workspace_id, doc_id, block_id, kind, position, text)
              select workspace_id, id, 'b' || n, 'paragraph', n, 'Words ' || n
              from (select * from docs order by id limit 200) as doc
                cross join generate_series(0, 41) as n`,
          );
          yield* analyzePlanDatabase;
          const cardsOfKind = (kind: "doc" | "sheets", blockId: string | null) =>
            Effect.gen(function* () {
              const rows = yield* drizzle.execute<{ readonly id: string }>(
                sql`select id from docs where kind = ${kind} order by id limit ${cardCount}`,
                "objects",
              );
              const accesses = yield* findDocAccesses(
                member,
                rows.map((row) => row.id),
              );
              assert.strictEqual(accesses.size, cardCount);
              return [...accesses.values()].map((access, index) => ({ index, access, blockId }));
            });

          const sheets = yield* explain(docCardsStatement(yield* cardsOfKind("sheets", "b40")));
          assertReads(sheets, "docs", cardCount);
          assertReads(sheets, "doc_blocks", cardCount);
          assert.include(JSON.stringify(sheets), `"Index Name":"doc_blocks_doc_id_block_id_idx"`);

          const whole = yield* explain(docCardsStatement(yield* cardsOfKind("doc", null)));
          assertReads(whole, "docs", cardCount);
          // The 24 blocks a preview reads at most.
          assertReads(whole, "doc_blocks", cardCount * 24);
        }),
      ),
    planTestTimeout,
  );

  it.live(
    "read each message by its id, and each channel and membership asked for",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const owner = yield* insertUser("Owner");
          const { id: workspaceId } = yield* createWorkspace({ name: "Cards", userId: owner });
          const member = yield* findWorkspaceMember({ workspaceId, userId: owner });
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(
            sql`insert into channels (workspace_id, name, visibility, created_by)
              select ${workspaceId}::uuid, 'channel-' || n,
                case when n % 2 = 0 then 'public' else 'private' end, ${owner}
              from generate_series(1, 2000) as n`,
          );
          // Enough memberships that reading them all costs more than one probe a channel.
          for (const name of ["Ada", "Bram", "Cleo", "Dev", "Eva", "Finn"]) {
            const userId = yield* insertUser(name);
            yield* addWorkspaceMemberForTests({ workspaceId, userId, role: "member" });
          }
          yield* drizzle.execute(
            sql`insert into channel_members (workspace_id, channel_id, user_id)
              select channels.workspace_id, channels.id, person.user_id
              from channels join workspace_members as person using (workspace_id)
              where channels.name <> 'general' and right(channels.name, 1) <> '9'`,
          );
          const generalId = (yield* listChannelsOf(member)).find((each) => each.isGeneral)!.id;
          yield* insertMessagesForTests({
            workspaceId,
            channelId: generalId,
            authorUserId: owner,
            count: 3_000,
          });
          yield* analyzePlanDatabase;
          const idsOf = (statement: SQL) =>
            Effect.map(drizzle.execute<{ readonly id: string }>(statement, "objects"), (rows) =>
              rows.map((row) => row.id),
            );

          const channelIds = yield* idsOf(
            sql`select id from channels where name <> 'general' order by id limit ${cardCount}`,
          );
          const channels = yield* explain(
            channelAccessQuery(drizzle, workspaceId, owner, channelIds).getSQL(),
          );
          assertReads(channels, "channels", cardCount);
          assertReads(channels, "channel_members", cardCount);

          const access = yield* findChannelAccess(member, generalId);
          const messageIds = yield* idsOf(
            sql`select id from messages where kind = 'text' order by id limit ${cardCount}`,
          );
          const messages = yield* explain(
            messageCardsStatement(
              workspaceId,
              messageIds.map((messageId, index) => ({ index, access, messageId })),
            ),
          );
          assertReads(messages, "messages", cardCount);
          assertReads(messages, "channels", cardCount);
        }),
      ),
    planTestTimeout,
  );
});

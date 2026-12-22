import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import {
  addChannelMember,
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
  NotAWorkspaceMember,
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
} from "../src/testing.ts";
import { whiteboardCardExcerptMaxLength } from "../src/whiteboardCards.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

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
    "preview the start of a doc's text, or of the slide asked for",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const member = yield* team.memberOf(team.people.owner);
          const project = (
            docId: string,
            kind: "doc" | "slides",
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
          yield* project(team.docIds.inSpace, "slides", [
            ["s1", "Intro"],
            ["s2", "Pricing"],
          ]);
          const slides = { kind: "slides", docId: team.docIds.inSpace } as const;
          const answers = yield* readWhiteboardCards(member, [
            { kind: "doc", docId: team.docIds.mine },
            slides,
            { ...slides, blockId: "s2" },
            { ...slides, blockId: "gone" },
            // Not an id Postgres could be asked for: the whole deck.
            { ...slides, blockId: "\u0000" },
            { kind: "doc", docId: team.docIds.withPerson },
          ]);
          assert.deepStrictEqual(
            answers.map((card) => (card === null || card.kind === "message" ? null : card.preview)),
            [`Plan\n${"x".repeat(795)}`, "Intro\nPricing", "Pricing", "", "Intro\nPricing", ""],
          );
        }),
      ),
    timeout,
  );
});

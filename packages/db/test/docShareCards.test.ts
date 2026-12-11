import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  addChannelMember,
  createChannel,
  createDoc,
  createDocFolder,
  createWorkspace,
  deleteDoc,
  DocRoleNotAllowed,
  findChannelAccess,
  findDocAccess,
  findWorkspaceMember,
  getDoc,
  listDocs,
  listMessagesBefore,
  makeDocPrivate,
  moveDocToFolder,
  NoDocAccess,
  postDocCard,
  shareDoc,
  startConversation,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import type { WorkspaceRole } from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * The share menu's rules against the real local Postgres: whether a share
 * is new (so a card is posted once), several entries at once, moving a
 * doc back to Private, what owners, admins and guests may do, and the doc
 * card a share posts in a channel or a one-to-one.
 */

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Fernhill", userId: owner });
  const add = (userName: string, role: WorkspaceRole = "member") =>
    Effect.gen(function* () {
      const userId = yield* insertUser(userName);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const docOf = (userId: string, docId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findDocAccess(member, docId));
  const owned = (userId: string, title = "January board update") =>
    Effect.gen(function* () {
      const doc = yield* createDoc(yield* memberOf(userId), { title });
      return yield* docOf(userId, doc.id);
    });
  const channel = (userId: string, name: string) =>
    Effect.map(
      Effect.flatMap(memberOf(userId), (member) =>
        createChannel(member, { name, visibility: "private" }),
      ),
      (created) => created.id,
    );
  const channelAccessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const addToChannel = (actorId: string, channelId: string, userId: string) =>
    Effect.flatMap(channelAccessOf(actorId, channelId), (access) =>
      addChannelMember(access, userId),
    );
  return { owner, add, memberOf, docOf, owned, channel, channelAccessOf, addToChannel };
});

const user = (userId: string) => ({ kind: "user", userId }) as const;
const channel = (channelId: string) => ({ kind: "channel", channelId }) as const;

describe("sharing from the share menu", () => {
  it.live(
    "says a share is new only the first time, not when its role changes",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const maya = yield* team.add("Maya");
          const priya = yield* team.add("Priya");
          const launch = yield* team.channel(maya, "launch");
          const doc = yield* team.owned(maya);
          const first = yield* shareDoc(doc, { target: user(priya), role: "view" });
          assert.isTrue(first.added);
          const again = yield* shareDoc(doc, { target: user(priya), role: "edit" });
          assert.isFalse(again.added);
          assert.isTrue((yield* shareDoc(doc, { target: channel(launch), role: "view" })).added);
          assert.isFalse((yield* shareDoc(doc, { target: channel(launch), role: "edit" })).added);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps several entries at once, and gives someone in both the highest role",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const maya = yield* team.add("Maya");
          const priya = yield* team.add("Priya");
          const jonah = yield* team.add("Jonah");
          const launch = yield* team.channel(maya, "launch");
          yield* team.addToChannel(maya, launch, priya);
          yield* team.addToChannel(maya, launch, jonah);
          const doc = yield* team.owned(maya);
          yield* shareDoc(doc, { target: user(priya), role: "edit" });
          const shared = yield* shareDoc(doc, { target: channel(launch), role: "view" });
          assert.deepStrictEqual(
            shared.doc.entries.map((entry) => [entry.name, entry.role]),
            [
              ["Priya", "edit"],
              ["launch", "view"],
            ],
          );
          assert.strictEqual((yield* team.docOf(priya, doc.docId)).docRole, "edit");
          assert.strictEqual((yield* team.docOf(jonah, doc.docId)).docRole, "view");
        }),
      ),
    timeout,
  );

  it.live(
    "lets a guest in a channel edit, comment or view as the channel's role says",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ada = yield* team.add("Ada", "admin");
          const guest = yield* team.add("Guest", "guest");
          const ops = yield* team.channel(ada, "ops");
          yield* team.addToChannel(ada, ops, guest);
          const doc = yield* team.owned(ada);
          for (const role of ["view", "comment", "edit"] as const) {
            yield* shareDoc(doc, { target: channel(ops), role });
            assert.strictEqual((yield* team.docOf(guest, doc.docId)).docRole, role);
          }
        }),
      ),
    timeout,
  );
});

describe("moving a doc back to Private", () => {
  it.live(
    "removes every entry at once, back in its owner's folder, and names who lost it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const maya = yield* team.add("Maya");
          const priya = yield* team.add("Priya");
          const jonah = yield* team.add("Jonah");
          const launch = yield* team.channel(maya, "launch");
          yield* team.addToChannel(maya, launch, jonah);
          const doc = yield* team.owned(maya);
          const folder = yield* createDocFolder(yield* team.memberOf(maya), { name: "Board" });
          yield* moveDocToFolder(doc, { folderId: folder.id });
          yield* shareDoc(doc, { target: user(priya), role: "edit" });
          yield* shareDoc(doc, { target: channel(launch), role: "view" });
          const changed = yield* makeDocPrivate(doc);
          assert.isFalse(changed.doc.isShared);
          assert.deepStrictEqual(changed.doc.entries, []);
          assert.strictEqual(changed.doc.folderId, folder.id);
          assert.deepStrictEqual(changed.affectedUserIds, [maya, priya, jonah].toSorted());
          for (const userId of [priya, jonah]) {
            const refused = yield* team.docOf(userId, doc.docId).pipe(Effect.flip);
            assert.instanceOf(refused, NoDocAccess);
          }
          const again = yield* makeDocPrivate(doc);
          assert.deepStrictEqual(again.affectedUserIds, [maya]);
        }),
      ),
    timeout,
  );

  it.live(
    "is its owner's alone",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const maya = yield* team.add("Maya");
          const priya = yield* team.add("Priya");
          const doc = yield* team.owned(maya);
          yield* shareDoc(doc, { target: user(priya), role: "edit" });
          const refused = yield* makeDocPrivate(yield* team.docOf(priya, doc.docId)).pipe(
            Effect.flip,
          );
          assert.instanceOf(refused, DocRoleNotAllowed);
          assert.isTrue((yield* getDoc(doc)).isShared);
        }),
      ),
    timeout,
  );
});

describe("owners and admins of the workspace", () => {
  it.live(
    "may delete a Shared doc they are not on, and never open or delete a Private one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ada = yield* team.add("Ada", "admin");
          const maya = yield* team.add("Maya");
          const priya = yield* team.add("Priya");
          const secret = yield* team.owned(maya, "Private notes");
          for (const actor of [ada, team.owner]) {
            assert.instanceOf(
              yield* team.docOf(actor, secret.docId).pipe(Effect.flip),
              NoDocAccess,
            );
            const listed = yield* listDocs(yield* team.memberOf(actor));
            assert.isFalse(listed.docs.some((doc) => doc.id === secret.docId));
            const refused = yield* deleteDoc(yield* team.memberOf(actor), secret.docId).pipe(
              Effect.flip,
            );
            assert.instanceOf(refused, NoDocAccess);
          }
          const shared = yield* team.owned(maya);
          yield* shareDoc(shared, { target: user(priya), role: "view" });
          const deleted = yield* deleteDoc(yield* team.memberOf(ada), shared.docId);
          assert.isTrue(deleted.wasShared);
          assert.deepStrictEqual(deleted.affectedUserIds, [maya, priya].toSorted());
        }),
      ),
    timeout,
  );
});

describe("a doc card", () => {
  it.live(
    "is posted in a channel as a doc-shared entry with its author, title and role",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const maya = yield* team.add("Maya");
          const launch = yield* team.channel(maya, "launch");
          const access = yield* team.channelAccessOf(maya, launch);
          const doc = yield* team.owned(maya);
          const sent = yield* postDocCard(access, {
            docId: doc.docId,
            title: "January board update",
            role: "view",
          });
          assert.isNull(sent.conversationPeopleIds);
          assert.strictEqual(sent.message.text, "");
          assert.strictEqual(sent.message.author?.userId, maya);
          assert.deepStrictEqual(sent.message.event, {
            kind: "doc-shared",
            docId: doc.docId,
            title: "January board update",
            role: "view",
          });
          const page = yield* listMessagesBefore(access, {
            before: undefined,
            limit: 10,
            by: "position",
          });
          assert.deepStrictEqual(
            page.messages.map((message) => message.event?.kind ?? "text"),
            ["doc-shared"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "is posted in the one-to-one with the person, which then shows for both",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const maya = yield* team.add("Maya");
          const priya = yield* team.add("Priya");
          const started = yield* startConversation(yield* team.memberOf(maya), [priya]);
          const dm = started.conversation.id;
          const sent = yield* postDocCard(yield* team.channelAccessOf(maya, dm), {
            docId: crypto.randomUUID(),
            title: "Plan",
            role: "edit",
          });
          assert.deepStrictEqual(sent.conversationPeopleIds, [maya, priya].toSorted());
          assert.strictEqual(sent.message.sequence, 1);
          const page = yield* listMessagesBefore(yield* team.channelAccessOf(priya, dm), {
            before: undefined,
            limit: 10,
          });
          assert.strictEqual(page.messages[0]?.event?.kind, "doc-shared");
        }),
      ),
    timeout,
  );

  it.live(
    "is refused in a channel its author is not in",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const maya = yield* team.add("Maya", "admin");
          const launch = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "launch",
            visibility: "public",
          });
          const refused = yield* postDocCard(yield* team.channelAccessOf(maya, launch.id), {
            docId: crypto.randomUUID(),
            title: "Plan",
            role: "view",
          }).pipe(Effect.flip);
          assert.instanceOf(refused, WorkspaceRoleNotAllowed);
        }),
      ),
    timeout,
  );
});

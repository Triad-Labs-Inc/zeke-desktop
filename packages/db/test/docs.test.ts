import { assert, describe, it } from "@effect/vitest";
import { olderClientDocKinds } from "@zeke/shared/docRules";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf, toDatabaseError } from "../src/Database.ts";
import {
  docAccessQuery,
  docKindCondition,
  docRowsQuery,
  reachableDocIds,
} from "../src/docReads.ts";
import {
  addChannelMember,
  createChannel,
  createDoc,
  createDocFolder,
  createWorkspace,
  deleteDoc,
  deleteDocFolder,
  deleteWorkspace,
  type DocAccessEntry,
  DocFolderNameNotValid,
  DocFolderNotFound,
  DocRoleNotAllowed,
  DocShareTargetInvalid,
  DocTitleNotValid,
  findChannelAccess,
  findDocAccess,
  findDocAccesses,
  findDocAccessForUser,
  findWorkspaceMember,
  getDoc,
  leaveChannel,
  listDocIdsForWorkspaceMember,
  listDocIdsSharedWithChannel,
  readDocRolesForUsers,
  readDocRolesOfUser,
  listChannelsOf,
  listDocAudienceUserIds,
  listDocs,
  moveDocToFolder,
  NoDocAccess,
  NotAWorkspaceMember,
  removeWorkspaceMember,
  renameDoc,
  renameDocFolder,
  shareDoc,
  startConversation,
  unshareDoc,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { docAccess, docFolders, docs, type WorkspaceRole } from "../src/schema.ts";
import { addWorkspaceMemberForTests, endGuestAccessForTests } from "../src/testing.ts";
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
 * Docs and doc folders against the real local Postgres: who has a doc
 * (Private, shared with people, shared with channels), what each role may
 * do, who may delete, private folders, and isolation between workspaces.
 */

const makeTeam = (name: string) =>
  Effect.gen(function* () {
    const owner = yield* insertUser("Owner");
    const workspace = yield* createWorkspace({ name, userId: owner });
    const add = (userName: string, role: WorkspaceRole = "member") =>
      Effect.gen(function* () {
        const userId = yield* insertUser(userName);
        yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
        return userId;
      });
    const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
    const docOf = (userId: string, docId: string) =>
      Effect.flatMap(memberOf(userId), (member) => findDocAccess(member, docId));
    const listOf = (userId: string) => Effect.flatMap(memberOf(userId), listDocs);
    const listedIds = (userId: string) =>
      Effect.map(listOf(userId), (list) => list.docs.map((doc) => doc.id));
    const create = (userId: string, title = "Plan") =>
      Effect.flatMap(memberOf(userId), (member) => createDoc(member, { title }));
    /** A doc of `userId`'s, as its owner's `DocAccess`. */
    const owned = (userId: string, title = "Plan") =>
      Effect.flatMap(create(userId, title), (doc) => docOf(userId, doc.id));
    const channel = (userId: string, channelName: string, visibility: "public" | "private") =>
      Effect.map(
        Effect.flatMap(memberOf(userId), (member) =>
          createChannel(member, { name: channelName, visibility }),
        ),
        (created) => created.id,
      );
    const channelAccessOf = (userId: string, channelId: string) =>
      Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
    const addToChannel = (actorId: string, channelId: string, userId: string) =>
      Effect.flatMap(channelAccessOf(actorId, channelId), (access) =>
        addChannelMember(access, userId),
      );
    const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
    return {
      workspaceId: workspace.id,
      owner,
      add,
      memberOf,
      docOf,
      listOf,
      listedIds,
      create,
      owned,
      channel,
      channelAccessOf,
      addToChannel,
      generalId,
    };
  });

const user = (userId: string) => ({ kind: "user", userId }) as const;
const channel = (channelId: string) => ({ kind: "channel", channelId }) as const;

/** An access list entry by its person's id, or its channel's name. */
const nameOf = (entry: DocAccessEntry) => (entry.kind === "user" ? entry.userId : entry.name);

/** Titles and folder names Postgres cannot store as given: a NUL, and lone surrogates. */
const unstorableNames = ["Plan\u0000", "Plan \ud83c", "\udf3f Plan"];

describe("a Private doc", () => {
  it.live(
    "starts trimmed, Private, with edit for its owner",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const created = yield* team.create(ada, "  Kestrel Freight plan  ");
          assert.strictEqual(created.title, "Kestrel Freight plan");
          assert.isTrue(created.isOwner);
          assert.isFalse(created.isShared);
          assert.strictEqual(created.role, "edit");
          assert.strictEqual(created.formatVersion, 1);
          const access = yield* team.docOf(ada, created.id);
          assert.strictEqual(access.docRole, "edit");
          assert.isTrue(access.isOwner);
          assert.isFalse(access.isShared);
          const renamed = yield* renameDoc(access, { title: "Routes" });
          assert.strictEqual(renamed.doc.title, "Routes");
          assert.deepStrictEqual(renamed.affectedUserIds, [ada]);
          assert.deepStrictEqual((yield* getDoc(access)).entries, []);
        }),
      ),
    timeout,
  );

  it.live(
    "is its owner's alone: owners and admins of the workspace cannot open, list or delete it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const admin = yield* team.add("Admin", "admin");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const doc = yield* team.create(ada);
          for (const other of [team.owner, admin, bram]) {
            assert.instanceOf(yield* team.docOf(other, doc.id).pipe(Effect.flip), NoDocAccess);
            const notDeleted = yield* deleteDoc(yield* team.memberOf(other), doc.id).pipe(
              Effect.flip,
            );
            assert.instanceOf(notDeleted, NoDocAccess);
            assert.deepStrictEqual(yield* team.listedIds(other), []);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "looks the same as an id that is not a uuid and one that names nothing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          for (const docId of ["not-a-uuid", crypto.randomUUID()]) {
            assert.instanceOf(yield* team.docOf(ada, docId).pipe(Effect.flip), NoDocAccess);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a title that is too long or that Postgres cannot store",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const access = yield* team.owned(ada);
          for (const title of ["x".repeat(201), ...unstorableNames]) {
            assert.instanceOf(
              yield* renameDoc(access, { title }).pipe(Effect.flip),
              DocTitleNotValid,
            );
            assert.instanceOf(yield* team.create(ada, title).pipe(Effect.flip), DocTitleNotValid);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "is deleted by its owner, and the answer carries no title",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const doc = yield* team.create(ada, "Routes");
          const deleted = yield* deleteDoc(yield* team.memberOf(ada), doc.id);
          assert.deepStrictEqual(deleted, {
            id: doc.id,
            ownerId: ada,
            wasShared: false,
            affectedUserIds: [ada],
            ownerInboxChanged: false,
          });
          assert.instanceOf(yield* team.docOf(ada, doc.id).pipe(Effect.flip), NoDocAccess);
        }),
      ),
    timeout,
  );
});

describe("sharing a doc with a person", () => {
  it.live(
    "gives them the role and lists the doc for them",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const owned = yield* team.owned(ada);
          const shared = yield* shareDoc(owned, { target: user(bram), role: "view" });
          assert.isTrue(shared.doc.isShared);
          assert.deepStrictEqual(shared.affectedUserIds, [ada, bram].toSorted());
          assert.deepStrictEqual(
            shared.doc.entries.map((entry) => [entry.kind, entry.role]),
            [["user", "view"]],
          );
          const access = yield* team.docOf(bram, owned.docId);
          assert.strictEqual(access.docRole, "view");
          assert.isFalse(access.isOwner);
          assert.isTrue(access.isShared);
          const [listed] = (yield* team.listOf(bram)).docs;
          assert.strictEqual(listed?.id, owned.docId);
          assert.strictEqual(listed?.role, "view");
          assert.isFalse(listed?.isOwner);
        }),
      ),
    timeout,
  );

  it.live(
    "changes the role in place: one entry per person",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const owned = yield* team.owned(ada);
          for (const role of ["view", "comment", "edit"] as const) {
            const shared = yield* shareDoc(owned, { target: user(bram), role });
            assert.strictEqual(shared.doc.entries.length, 1);
            assert.strictEqual((yield* team.docOf(bram, owned.docId)).docRole, role);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "lets editors rename it, never viewers or commenters",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const owned = yield* team.owned(ada);
          for (const role of ["view", "comment"] as const) {
            yield* shareDoc(owned, { target: user(bram), role });
            const access = yield* team.docOf(bram, owned.docId);
            assert.instanceOf(
              yield* renameDoc(access, { title: "Mine now" }).pipe(Effect.flip),
              DocRoleNotAllowed,
            );
          }
          yield* shareDoc(owned, { target: user(bram), role: "edit" });
          const renamed = yield* renameDoc(yield* team.docOf(bram, owned.docId), {
            title: "Shared plan",
          });
          assert.strictEqual(renamed.doc.title, "Shared plan");
          assert.deepStrictEqual(renamed.affectedUserIds, [ada, bram].toSorted());
        }),
      ),
    timeout,
  );

  it.live(
    "lets only its owner change the list or the folder",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const owned = yield* team.owned(ada);
          yield* shareDoc(owned, { target: user(bram), role: "edit" });
          const editor = yield* team.docOf(bram, owned.docId);
          for (const refused of [
            yield* shareDoc(editor, { target: user(ada), role: "view" }).pipe(Effect.flip),
            yield* unshareDoc(editor, { target: user(bram) }).pipe(Effect.flip),
            yield* moveDocToFolder(editor, { folderId: null }).pipe(Effect.flip),
          ]) {
            assert.instanceOf(refused, DocRoleNotAllowed);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "taking the last entry away makes it Private, and refuses an access read before",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const owned = yield* team.owned(ada);
          yield* shareDoc(owned, { target: user(bram), role: "edit" });
          const editor = yield* team.docOf(bram, owned.docId);
          const unshared = yield* unshareDoc(owned, { target: user(bram) });
          assert.isFalse(unshared.doc.isShared);
          assert.deepStrictEqual(unshared.affectedUserIds, [ada, bram].toSorted());
          assert.instanceOf(yield* team.docOf(bram, owned.docId).pipe(Effect.flip), NoDocAccess);
          assert.instanceOf(
            yield* renameDoc(editor, { title: "Too late" }).pipe(Effect.flip),
            NoDocAccess,
          );
          assert.instanceOf(yield* getDoc(editor).pipe(Effect.flip), NoDocAccess);
          assert.deepStrictEqual(yield* team.listedIds(bram), []);
          // Removing an entry that is not there changes nothing.
          const again = yield* unshareDoc(owned, { target: user(bram) });
          assert.deepStrictEqual(again.affectedUserIds, [ada]);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses the owner, people outside the workspace, and a guest whose end date passed",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const other = yield* makeTeam("Kestrel Freight");
          const ada = yield* team.add("Ada");
          const guest = yield* team.add("Guest", "guest");
          const outsider = yield* other.add("Outsider");
          yield* endGuestAccessForTests({ workspaceId: team.workspaceId, userId: guest });
          const owned = yield* team.owned(ada);
          for (const userId of [ada, outsider, guest, "nobody", "nul\u0000id"]) {
            const refused = yield* shareDoc(owned, { target: user(userId), role: "view" }).pipe(
              Effect.flip,
            );
            assert.instanceOf(refused, DocShareTargetInvalid);
          }
          assert.isFalse((yield* getDoc(owned)).isShared);
        }),
      ),
    timeout,
  );

  it.live(
    "ends with the person's membership: removing them deletes their entry, and rejoining does not bring it back",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const owned = yield* team.owned(ada);
          yield* shareDoc(owned, { target: user(bram), role: "edit" });
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), bram);
          assert.isFalse((yield* getDoc(owned)).isShared);
          yield* addWorkspaceMemberForTests({
            workspaceId: team.workspaceId,
            userId: bram,
            role: "member",
          });
          assert.instanceOf(yield* team.docOf(bram, owned.docId).pipe(Effect.flip), NoDocAccess);
        }),
      ),
    timeout,
  );
});

describe("sharing a doc with a person, with guests", () => {
  /**
   * Admin "Ada" (only owners and admins add guests to a channel) puts the
   * guest and Bram in the private channel "ops"; Cleo is in none of the
   * guest's channels.
   */
  const guestTeam = Effect.gen(function* () {
    const team = yield* makeTeam("Fernhill");
    const ada = yield* team.add("Ada", "admin");
    const bram = yield* team.add("Bram");
    const cleo = yield* team.add("Cleo");
    const guest = yield* team.add("Guest", "guest");
    const ops = yield* team.channel(ada, "ops", "private");
    yield* team.addToChannel(ada, ops, bram);
    yield* team.addToChannel(ada, ops, guest);
    return { team, ada, bram, cleo, guest, ops };
  });

  it.live(
    "lets a guest share with someone in one of their channels, never with anyone else",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, ada, bram, cleo, guest } = yield* guestTeam;
          const owned = yield* team.owned(guest);
          const shared = yield* shareDoc(owned, { target: user(bram), role: "view" });
          assert.deepStrictEqual(shared.affectedUserIds, [bram, guest].toSorted());
          yield* shareDoc(owned, { target: user(ada), role: "view" });
          for (const userId of [cleo, team.owner]) {
            const refused = yield* shareDoc(owned, { target: user(userId), role: "view" }).pipe(
              Effect.flip,
            );
            assert.instanceOf(refused, DocShareTargetInvalid);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "lets a member share with a guest only through a channel they share",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, bram, cleo, guest } = yield* guestTeam;
          yield* shareDoc(yield* team.owned(bram), { target: user(guest), role: "view" });
          const refused = yield* shareDoc(yield* team.owned(cleo), {
            target: user(guest),
            role: "view",
          }).pipe(Effect.flip);
          assert.instanceOf(refused, DocShareTargetInvalid);
        }),
      ),
    timeout,
  );

  it.live(
    "lets an owner or admin share with any guest, without a channel in common",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, guest } = yield* guestTeam;
          const admin = yield* team.add("Admin", "admin");
          for (const runner of [team.owner, admin]) {
            const shared = yield* shareDoc(yield* team.owned(runner), {
              target: user(guest),
              role: "comment",
            });
            assert.isTrue(shared.doc.isShared);
            assert.strictEqual((yield* team.docOf(guest, shared.doc.id)).docRole, "comment");
          }
        }),
      ),
    timeout,
  );
});

describe("sharing a doc with a channel", () => {
  /**
   * Admin "Ada" owns a doc; "ops" holds Bram and a guest, "design" holds
   * Bram; Cleo is in neither.
   */
  const channelTeam = Effect.gen(function* () {
    const team = yield* makeTeam("Fernhill");
    const ada = yield* team.add("Ada", "admin");
    const bram = yield* team.add("Bram");
    const cleo = yield* team.add("Cleo");
    const guest = yield* team.add("Guest", "guest");
    const ops = yield* team.channel(ada, "ops", "private");
    const design = yield* team.channel(ada, "design", "private");
    yield* team.addToChannel(ada, ops, bram);
    yield* team.addToChannel(ada, ops, guest);
    yield* team.addToChannel(ada, design, bram);
    const owned = yield* team.owned(ada);
    return { team, ada, bram, cleo, guest, ops, design, owned };
  });

  it.live(
    "reaches everyone in the channel, guests included, and nobody else",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, ada, bram, cleo, guest, ops, owned } = yield* channelTeam;
          const shared = yield* shareDoc(owned, { target: channel(ops), role: "view" });
          assert.deepStrictEqual(shared.affectedUserIds, [ada, bram, guest].toSorted());
          assert.strictEqual((yield* team.docOf(bram, owned.docId)).docRole, "view");
          assert.strictEqual((yield* team.docOf(guest, owned.docId)).docRole, "view");
          assert.instanceOf(yield* team.docOf(cleo, owned.docId).pipe(Effect.flip), NoDocAccess);
          assert.deepStrictEqual(yield* team.listedIds(guest), [owned.docId]);
          assert.deepStrictEqual(yield* team.listedIds(cleo), []);
          assert.deepStrictEqual(
            yield* listDocAudienceUserIds(owned),
            [ada, bram, guest].toSorted(),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "gives the highest role across person and channel entries",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, bram, guest, ops, design, owned } = yield* channelTeam;
          yield* shareDoc(owned, { target: channel(ops), role: "view" });
          yield* shareDoc(owned, { target: user(bram), role: "comment" });
          assert.strictEqual((yield* team.docOf(bram, owned.docId)).docRole, "comment");
          yield* shareDoc(owned, { target: channel(design), role: "edit" });
          assert.strictEqual((yield* team.docOf(bram, owned.docId)).docRole, "edit");
          const [listed] = (yield* team.listOf(bram)).docs;
          assert.strictEqual(listed?.role, "edit");
          assert.strictEqual((yield* team.docOf(guest, owned.docId)).docRole, "view");
          yield* unshareDoc(owned, { target: channel(design) });
          assert.strictEqual((yield* team.docOf(bram, owned.docId)).docRole, "comment");
        }),
      ),
    timeout,
  );

  it.live(
    "shows someone else only the channels they are in, and its owner every one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, ada, bram, guest, ops, design, owned } = yield* channelTeam;
          yield* shareDoc(owned, { target: channel(ops), role: "view" });
          yield* shareDoc(owned, { target: channel(design), role: "view" });
          yield* shareDoc(owned, { target: user(bram), role: "comment" });
          const [guestListed] = (yield* team.listOf(guest)).docs;
          assert.deepStrictEqual(guestListed?.sharedChannelIds, [ops]);
          const guestDetails = yield* getDoc(yield* team.docOf(guest, owned.docId));
          assert.deepStrictEqual(guestDetails.sharedChannelIds, [ops]);
          assert.deepStrictEqual(guestDetails.entries.map(nameOf), [bram, "ops"]);
          const [ownerListed] = (yield* team.listOf(ada)).docs;
          assert.deepStrictEqual(ownerListed?.sharedChannelIds, [ops, design].toSorted());
          const ownerDetails = yield* getDoc(owned);
          assert.deepStrictEqual(ownerDetails.sharedChannelIds, [ops, design].toSorted());
          assert.deepStrictEqual(ownerDetails.entries.map(nameOf), [bram, "design", "ops"]);
          assert.strictEqual(ownerDetails.ownerId, ada);
          assert.strictEqual(ownerDetails.ownerName, "Ada");
        }),
      ),
    timeout,
  );

  it.live(
    "ends at once for someone who leaves the channel",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, ada, bram, guest, ops, owned } = yield* channelTeam;
          yield* shareDoc(owned, { target: channel(ops), role: "edit" });
          const before = yield* team.docOf(bram, owned.docId);
          yield* leaveChannel(yield* team.channelAccessOf(bram, ops));
          assert.instanceOf(yield* team.docOf(bram, owned.docId).pipe(Effect.flip), NoDocAccess);
          assert.instanceOf(
            yield* renameDoc(before, { title: "Too late" }).pipe(Effect.flip),
            NoDocAccess,
          );
          assert.deepStrictEqual(yield* team.listedIds(bram), []);
          assert.deepStrictEqual(yield* listDocAudienceUserIds(owned), [ada, guest].toSorted());
        }),
      ),
    timeout,
  );

  it.live(
    "ends for a guest whose end date passed, who leaves the audience",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, ada, bram, guest, ops, owned } = yield* channelTeam;
          yield* shareDoc(owned, { target: channel(ops), role: "view" });
          yield* endGuestAccessForTests({ workspaceId: team.workspaceId, userId: guest });
          assert.instanceOf(
            yield* team.docOf(guest, owned.docId).pipe(Effect.flip),
            NotAWorkspaceMember,
          );
          assert.deepStrictEqual(yield* listDocAudienceUserIds(owned), [ada, bram].toSorted());
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a conversation, a private channel the owner is not in, and a channel of another workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const other = yield* makeTeam("Kestrel Freight");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const secret = yield* team.channel(team.owner, "secret", "private");
          const news = yield* team.channel(team.owner, "news", "public");
          const conversation = (yield* startConversation(yield* team.memberOf(ada), [bram]))
            .conversation.id;
          const owned = yield* team.owned(ada);
          for (const channelId of [conversation, secret, other.generalId, "not-a-uuid"]) {
            const refused = yield* shareDoc(owned, {
              target: channel(channelId),
              role: "view",
            }).pipe(Effect.flip);
            assert.instanceOf(refused, DocShareTargetInvalid);
          }
          // A public channel the owner may see, though they are not in it.
          const shared = yield* shareDoc(owned, { target: channel(news), role: "comment" });
          assert.isTrue(shared.doc.isShared);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a guest a public channel they are not in",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const guest = yield* team.add("Guest", "guest");
          const news = yield* team.channel(team.owner, "news", "public");
          const owned = yield* team.owned(guest);
          for (const channelId of [news, team.generalId]) {
            const refused = yield* shareDoc(owned, {
              target: channel(channelId),
              role: "view",
            }).pipe(Effect.flip);
            assert.instanceOf(refused, DocShareTargetInvalid);
          }
        }),
      ),
    timeout,
  );
});

describe("deleting a doc", () => {
  it.live(
    "refuses someone who has a Shared doc but runs nothing, and is NoDocAccess to someone without it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const cleo = yield* team.add("Cleo");
          const owned = yield* team.owned(ada);
          yield* shareDoc(owned, { target: user(bram), role: "edit" });
          assert.instanceOf(
            yield* deleteDoc(yield* team.memberOf(bram), owned.docId).pipe(Effect.flip),
            WorkspaceRoleNotAllowed,
          );
          assert.instanceOf(
            yield* deleteDoc(yield* team.memberOf(cleo), owned.docId).pipe(Effect.flip),
            NoDocAccess,
          );
          assert.isTrue((yield* getDoc(owned)).isShared);
        }),
      ),
    timeout,
  );

  it.live(
    "lets an admin delete a Shared doc they cannot open",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const admin = yield* team.add("Admin", "admin");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const owned = yield* team.owned(ada, "Kestrel Freight");
          yield* shareDoc(owned, { target: user(bram), role: "edit" });
          assert.instanceOf(yield* team.docOf(admin, owned.docId).pipe(Effect.flip), NoDocAccess);
          const deleted = yield* deleteDoc(yield* team.memberOf(admin), owned.docId);
          assert.deepStrictEqual(deleted, {
            id: owned.docId,
            ownerId: ada,
            wasShared: true,
            affectedUserIds: [ada, bram].toSorted(),
            ownerInboxChanged: false,
          });
          assert.instanceOf(yield* team.docOf(bram, owned.docId).pipe(Effect.flip), NoDocAccess);
        }),
      ),
    timeout,
  );

  it.live(
    "lets the workspace owner delete a doc shared with a channel",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const owned = yield* team.owned(ada);
          yield* shareDoc(owned, { target: channel(team.generalId), role: "view" });
          const deleted = yield* deleteDoc(yield* team.memberOf(team.owner), owned.docId);
          assert.isTrue(deleted.wasShared);
          assert.instanceOf(yield* team.docOf(ada, owned.docId).pipe(Effect.flip), NoDocAccess);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an admin a doc unshared again, as if it did not exist",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const admin = yield* team.add("Admin", "admin");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const owned = yield* team.owned(ada);
          yield* shareDoc(owned, { target: user(bram), role: "view" });
          yield* unshareDoc(owned, { target: user(bram) });
          assert.instanceOf(
            yield* deleteDoc(yield* team.memberOf(admin), owned.docId).pipe(Effect.flip),
            NoDocAccess,
          );
        }),
      ),
    timeout,
  );
});

describe("deleting a workspace", () => {
  it.live(
    "takes its docs, their folders and access lists with it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const adaMember = yield* team.memberOf(ada);
          const folder = yield* createDocFolder(adaMember, { name: "Ops" });
          const inFolder = yield* createDoc(adaMember, { title: "Inside", folderId: folder.id });
          yield* shareDoc(yield* team.docOf(ada, inFolder.id), {
            target: user(bram),
            role: "edit",
          });
          yield* shareDoc(yield* team.owned(bram), {
            target: channel(team.generalId),
            role: "view",
          });
          const deleted = yield* deleteWorkspace(yield* team.memberOf(team.owner));
          assert.strictEqual(deleted.docIds.length, 2);
          assert.include(deleted.docIds, inFolder.id);
          const drizzle = drizzleOf(yield* Database);
          for (const [table, workspaceId] of [
            [docs, docs.workspaceId],
            [docFolders, docFolders.workspaceId],
            [docAccess, docAccess.workspaceId],
          ] as const) {
            const left = yield* drizzle
              .select({ count: sql<number>`count(*)::int` })
              .from(table)
              .where(eq(workspaceId, team.workspaceId));
            assert.strictEqual(left[0]?.count, 0);
          }
        }),
      ),
    timeout,
  );
});

describe("the reads that close doc rooms", () => {
  it.live(
    "read each person's role now, null once they lost the doc",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada", "admin");
          const bram = yield* team.add("Bram");
          const cleo = yield* team.add("Cleo");
          const guest = yield* team.add("Guest", "guest");
          const ops = yield* team.channel(ada, "ops", "private");
          yield* team.addToChannel(ada, ops, bram);
          yield* team.addToChannel(ada, ops, guest);
          const owned = yield* team.owned(ada);
          yield* shareDoc(owned, { target: channel(ops), role: "view" });
          yield* shareDoc(owned, { target: user(bram), role: "edit" });
          const first = yield* readDocRolesForUsers(owned, [
            bram,
            ada,
            cleo,
            guest,
            bram,
            "nobody",
          ]);
          assert.deepStrictEqual(first.roles, [
            { userId: bram, role: "edit" },
            { userId: ada, role: "edit" },
            { userId: cleo, role: null },
            { userId: guest, role: "view" },
            { userId: "nobody", role: null },
          ]);
          assert.isAbove(first.readAtMicros, owned.readAtMicros);
          yield* endGuestAccessForTests({ workspaceId: team.workspaceId, userId: guest });
          yield* unshareDoc(owned, { target: user(bram) });
          const second = yield* readDocRolesForUsers(owned, [bram, guest]);
          assert.deepStrictEqual(second.roles, [
            { userId: bram, role: "view" },
            { userId: guest, role: null },
          ]);
          assert.isAbove(second.readAtMicros, first.readAtMicros);
          // Nobody left in the workspace still gets a read time.
          const nobody = yield* readDocRolesForUsers(owned, ["nobody"]);
          assert.deepStrictEqual(nobody.roles, [{ userId: "nobody", role: null }]);
          assert.isAbove(nobody.readAtMicros, second.readAtMicros);
          // Nobody asked about: the doc's Space is still read, at a read time.
          const noOne = yield* readDocRolesForUsers(owned, []);
          assert.deepStrictEqual(noOne.roles, []);
          assert.isNull(noOne.spaceId);
          assert.isAbove(noOne.readAtMicros, nobody.readAtMicros);
        }),
      ),
    timeout,
  );

  it.live(
    "list a member's docs, most recently edited first, and read their roles on them",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada", "admin");
          const bram = yield* team.add("Bram");
          const ops = yield* team.channel(ada, "ops", "private");
          yield* team.addToChannel(ada, ops, bram);
          const own = yield* team.owned(bram, "Own");
          const viaPerson = yield* team.owned(ada, "Person");
          const viaChannel = yield* team.owned(ada, "Channel");
          const notShared = yield* team.owned(ada, "Private");
          yield* shareDoc(viaPerson, { target: user(bram), role: "comment" });
          yield* shareDoc(viaChannel, { target: channel(ops), role: "view" });
          const adaMember = yield* team.memberOf(ada);
          const listed = yield* listDocIdsForWorkspaceMember(adaMember, bram, 10);
          assert.deepStrictEqual(
            listed.toSorted(),
            [own.docId, viaPerson.docId, viaChannel.docId].toSorted(),
          );
          assert.lengthOf(yield* listDocIdsForWorkspaceMember(adaMember, bram, 2), 2);
          const read = yield* readDocRolesOfUser(adaMember, bram, [
            own.docId,
            viaPerson.docId,
            viaChannel.docId,
            notShared.docId,
            "not-a-uuid",
          ]);
          assert.deepStrictEqual(read.roles, [
            { docId: own.docId, role: "edit" },
            { docId: viaPerson.docId, role: "comment" },
            { docId: viaChannel.docId, role: "view" },
            { docId: notShared.docId, role: null },
          ]);
          assert.isAbove(read.readAtMicros, viaChannel.readAtMicros);
          const opsAccess = yield* team.channelAccessOf(bram, ops);
          assert.deepStrictEqual(yield* listDocIdsSharedWithChannel(opsAccess), [viaChannel.docId]);
          yield* leaveChannel(opsAccess);
          assert.deepStrictEqual(
            (yield* readDocRolesOfUser(opsAccess, bram, [viaChannel.docId])).roles,
            [{ docId: viaChannel.docId, role: null }],
          );
          yield* removeWorkspaceMember(adaMember, bram);
          const removed = yield* readDocRolesOfUser(adaMember, bram, [own.docId]);
          assert.deepStrictEqual(removed.roles, [{ docId: own.docId, role: null }]);
          assert.isAbove(removed.readAtMicros, read.readAtMicros);
        }),
      ),
    timeout,
  );
});

describe("docs between workspaces", () => {
  it.live(
    "never cross: a doc, its sharing and its folders stay in their workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const other = yield* makeTeam("Kestrel Freight");
          yield* addWorkspaceMemberForTests({
            workspaceId: other.workspaceId,
            userId: ada,
            role: "admin",
          });
          const doc = yield* team.create(ada);
          yield* shareDoc(yield* team.docOf(ada, doc.id), {
            target: channel(team.generalId),
            role: "edit",
          });
          const folder = yield* createDocFolder(yield* team.memberOf(ada), { name: "Fernhill" });

          // Ada herself, through her membership of the other workspace.
          assert.instanceOf(yield* other.docOf(ada, doc.id).pipe(Effect.flip), NoDocAccess);
          assert.instanceOf(yield* other.docOf(other.owner, doc.id).pipe(Effect.flip), NoDocAccess);
          assert.instanceOf(
            yield* deleteDoc(yield* other.memberOf(ada), doc.id).pipe(Effect.flip),
            NoDocAccess,
          );
          assert.deepStrictEqual(yield* other.listOf(ada), { docs: [], folders: [] });
          for (const refused of [
            yield* createDoc(yield* other.memberOf(ada), { folderId: folder.id }).pipe(Effect.flip),
            yield* renameDocFolder(yield* other.memberOf(ada), {
              folderId: folder.id,
              name: "Taken",
            }).pipe(Effect.flip),
            yield* deleteDocFolder(yield* other.memberOf(ada), { folderId: folder.id }).pipe(
              Effect.flip,
            ),
          ]) {
            assert.instanceOf(refused, DocFolderNotFound);
          }
        }),
      ),
    timeout,
  );
});

describe("doc folders", () => {
  it.live(
    "are trimmed, and refuse a blank or too long name and one Postgres cannot store",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const adaMember = yield* team.memberOf(yield* team.add("Ada"));
          const folder = yield* createDocFolder(adaMember, { name: "  Kestrel Freight  " });
          assert.strictEqual(folder.name, "Kestrel Freight");
          for (const name of ["", "   ", "f".repeat(101), ...unstorableNames]) {
            assert.instanceOf(
              yield* createDocFolder(adaMember, { name }).pipe(Effect.flip),
              DocFolderNameNotValid,
            );
            assert.instanceOf(
              yield* renameDocFolder(adaMember, { folderId: folder.id, name }).pipe(Effect.flip),
              DocFolderNameNotValid,
            );
          }
          const renamed = yield* renameDocFolder(adaMember, { folderId: folder.id, name: "Ops" });
          assert.strictEqual(renamed.name, "Ops");
        }),
      ),
    timeout,
  );

  it.live(
    "are their owner's alone: owners and admins cannot see, rename, delete or use one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const admin = yield* team.add("Admin", "admin");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const folder = yield* createDocFolder(yield* team.memberOf(ada), { name: "Ops" });
          for (const other of [team.owner, admin, bram]) {
            const otherMember = yield* team.memberOf(other);
            assert.deepStrictEqual((yield* listDocs(otherMember)).folders, []);
            for (const refused of [
              yield* renameDocFolder(otherMember, { folderId: folder.id, name: "Mine" }).pipe(
                Effect.flip,
              ),
              yield* deleteDocFolder(otherMember, { folderId: folder.id }).pipe(Effect.flip),
              yield* createDoc(otherMember, { folderId: folder.id }).pipe(Effect.flip),
            ]) {
              assert.instanceOf(refused, DocFolderNotFound);
            }
          }
          assert.instanceOf(
            yield* moveDocToFolder(yield* team.owned(bram), { folderId: folder.id }).pipe(
              Effect.flip,
            ),
            DocFolderNotFound,
          );
          assert.instanceOf(
            yield* renameDocFolder(yield* team.memberOf(ada), { folderId: "nope", name: "x" }).pipe(
              Effect.flip,
            ),
            DocFolderNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "take a doc at its creation, and by moving it in and out",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const adaMember = yield* team.memberOf(ada);
          const folder = yield* createDocFolder(adaMember, { name: "Ops" });
          const inFolder = yield* createDoc(adaMember, { title: "Inside", folderId: folder.id });
          assert.strictEqual(inFolder.folderId, folder.id);
          const loose = yield* team.owned(ada, "Loose");
          assert.strictEqual(
            (yield* moveDocToFolder(loose, { folderId: folder.id })).folderId,
            folder.id,
          );
          assert.isNull((yield* moveDocToFolder(loose, { folderId: null })).folderId);
          assert.deepStrictEqual(
            (yield* listDocs(adaMember)).folders.map((listed) => listed.id),
            [folder.id],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "keep a shared doc in its owner's folder, hidden from everyone else, and show it there once unshared",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const adaMember = yield* team.memberOf(ada);
          const folder = yield* createDocFolder(adaMember, { name: "Ops" });
          const inFolder = yield* createDoc(adaMember, { title: "Inside", folderId: folder.id });
          const access = yield* team.docOf(ada, inFolder.id);
          const shared = yield* shareDoc(access, { target: user(bram), role: "view" });
          assert.strictEqual(shared.doc.folderId, folder.id);
          const seenByBram = (yield* team.listOf(bram)).docs.find((doc) => doc.id === inFolder.id);
          assert.isNull(seenByBram?.folderId);
          assert.isNull((yield* getDoc(yield* team.docOf(bram, inFolder.id))).folderId);
          const unshared = yield* unshareDoc(access, { target: user(bram) });
          assert.strictEqual(unshared.doc.folderId, folder.id);
        }),
      ),
    timeout,
  );

  it.live(
    "keep their docs when deleted, out of any folder",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const adaMember = yield* team.memberOf(ada);
          const folder = yield* createDocFolder(adaMember, { name: "Ops" });
          const first = yield* createDoc(adaMember, { title: "First", folderId: folder.id });
          const second = yield* createDoc(adaMember, { title: "Second", folderId: folder.id });
          const movedOut = yield* deleteDocFolder(adaMember, { folderId: folder.id });
          assert.deepStrictEqual(movedOut, [first.id, second.id].toSorted());
          const after = yield* listDocs(adaMember);
          assert.deepStrictEqual(after.folders, []);
          assert.deepStrictEqual(
            after.docs.map((doc) => doc.id).toSorted(),
            [first.id, second.id].toSorted(),
          );
          assert.isTrue(after.docs.every((doc) => doc.folderId === null));
          assert.instanceOf(
            yield* deleteDocFolder(adaMember, { folderId: folder.id }).pipe(Effect.flip),
            DocFolderNotFound,
          );
        }),
      ),
    timeout,
  );
});

/** The scans of the tables the doc queries read. */
const scansOf = (explained: ReturnType<typeof decodeExplained>) =>
  planNodes(explained[0]["QUERY PLAN"][0].Plan).filter(
    (node) =>
      node["Relation Name"] === "docs" ||
      node["Relation Name"] === "doc_access" ||
      node["Relation Name"] === "channel_members",
  );

/**
 * Asserts the doc tables are read through indexes and no scan visits more
 * than `most` rows. `channel_members` holds a handful of rows here, so
 * the planner may scan it whole.
 */
const assertSelectiveScans = (explained: ReturnType<typeof decodeExplained>, most = 50) => {
  const scans = scansOf(explained);
  assert.isNotEmpty(scans);
  for (const scan of scans) {
    if (scan["Relation Name"] !== "channel_members") {
      assert.notStrictEqual(scan["Node Type"], "Seq Scan", JSON.stringify(scan));
    }
    assert.isAtMost(rowsVisited(scan), most, JSON.stringify(scan));
  }
};

describe("the doc queries", () => {
  it.live(
    "find one doc and list one person's docs through indexes, never scanning every doc",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const cleo = yield* team.add("Cleo");
          const drizzle = drizzleOf(yield* Database);
          // Many docs of Ada's, every one shared with Cleo, a few with Bram
          // directly and a few with "general", which Bram is in. Cleo's
          // entries make reading all of `doc_access` cost several times the
          // per-doc probes of Bram's ~20 docs: with 3,000, a hashed SubPlan
          // that read it all came out within a few percent of them, and
          // Postgres chose it on some runs.
          yield* drizzle.execute(
            sql`insert into ${docs} (workspace_id, owner_id, title)
                select ${team.workspaceId}::uuid, ${ada}, 'Doc ' || n from generate_series(1, 12000) as n`,
          );
          yield* drizzle.execute(
            sql`insert into ${docAccess} (workspace_id, doc_id, user_id, role)
                select workspace_id, id, ${cleo}, 'view' from ${docs}
                where workspace_id = ${team.workspaceId}::uuid`,
          );
          yield* drizzle.execute(
            sql`insert into ${docAccess} (workspace_id, doc_id, user_id, role)
                select workspace_id, id, ${bram}, 'edit' from ${docs}
                where workspace_id = ${team.workspaceId}::uuid order by id desc limit 10`,
          );
          yield* drizzle.execute(
            sql`insert into ${docAccess} (workspace_id, doc_id, channel_id, role)
                select workspace_id, id, ${team.generalId}::uuid, 'view' from ${docs}
                where workspace_id = ${team.workspaceId}::uuid order by id desc offset 10 limit 10`,
          );
          const bramDocs = yield* team.listedIds(bram);
          assert.strictEqual(bramDocs.length, 20);
          const bramDoc = bramDocs[0] ?? "";
          const closedDocs = (yield* drizzle
            .select({ id: docs.id })
            .from(docs)
            .where(and(eq(docs.workspaceId, team.workspaceId), notInArray(docs.id, bramDocs)))
            .limit(20)).map((doc) => doc.id);
          assert.strictEqual(closedDocs.length, 20);
          yield* analyzePlanDatabase;

          const explain = (query: { readonly getSQL: () => ReturnType<typeof sql> }) =>
            drizzle.execute(sql`explain (analyze, format json) ${query.getSQL()}`).pipe(
              Effect.mapError(toDatabaseError),
              Effect.map((result) => decodeExplained(result.rows)),
            );
          const found = yield* explain(docAccessQuery(drizzle, team.workspaceId, bram, bramDoc));
          assertSelectiveScans(found);
          assert.include(JSON.stringify(found), `"Index Name":"doc_access_doc_id_idx"`);

          // Many docs at once (a whiteboard's cards), some of which Bram may not open.
          const many = yield* explain(
            docAccessQuery(drizzle, team.workspaceId, bram, [...bramDocs, ...closedDocs]),
          );
          // Each doc has at most two entries.
          assertSelectiveScans(many, 2 * (bramDocs.length + closedDocs.length));
          const access = yield* findDocAccesses(yield* team.memberOf(bram), [
            ...bramDocs,
            ...closedDocs,
          ]);
          assert.deepStrictEqual([...access.keys()].toSorted(), bramDocs.toSorted());

          const listed = yield* explain(
            docRowsQuery(
              drizzle,
              team.workspaceId,
              bram,
              sql`${docs.id} in (${reachableDocIds(team.workspaceId, bram)})`,
            ),
          );
          assertSelectiveScans(listed);
          const json = JSON.stringify(listed);
          assert.include(json, `"Index Name":"doc_access_workspace_id_user_id_idx"`);
          assert.include(json, `"Index Name":"doc_access_workspace_id_channel_id_idx"`);
          assert.include(json, `"Index Name":"docs_workspace_id_owner_id_updated_at_idx"`);

          // An older client's list (prose docs only) reads the same way.
          const proseOnly = docKindCondition(olderClientDocKinds);
          const listedProse = yield* explain(
            docRowsQuery(
              drizzle,
              team.workspaceId,
              bram,
              sql`${docs.id} in (${reachableDocIds(team.workspaceId, bram)}) and ${proseOnly}`,
            ),
          );
          assertSelectiveScans(listedProse);
          assert.include(
            JSON.stringify(listedProse),
            `"Index Name":"doc_access_workspace_id_user_id_idx"`,
          );
        }),
      ),
    planTestTimeout,
  );
});

describe("findDocAccessForUser", () => {
  it.live(
    "verifies workspace membership and doc access in one query with NotAWorkspaceMember before NoDocAccess",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("Access");
          const member = yield* team.add("Member");
          const stranger = yield* insertUser("Stranger");
          const ownerMember = yield* team.memberOf(team.owner);
          const created = yield* createDoc(ownerMember, { title: "Private notes" });

          // Canonical stored UUIDs are returned even when requested in uppercase.
          const found = yield* findDocAccessForUser({
            workspaceId: team.workspaceId.toUpperCase(),
            userId: team.owner,
            docId: created.id.toUpperCase(),
          });
          assert.strictEqual(found.member.workspaceId, team.workspaceId);
          assert.strictEqual(found.member.userId, team.owner);
          assert.strictEqual(found.member.role, "owner");
          assert.strictEqual(found.access.workspaceId, team.workspaceId);
          assert.strictEqual(found.access.docId, created.id);
          assert.strictEqual(found.access.docRole, "edit");

          // Non-member fails with NotAWorkspaceMember even when docId is not a uuid.
          const nonMember = yield* Effect.flip(
            findDocAccessForUser({
              workspaceId: team.workspaceId,
              userId: stranger,
              docId: "not-a-uuid",
            }),
          );
          assert.instanceOf(nonMember, NotAWorkspaceMember);

          // Active member with invalid docId or another's Private doc fails with NoDocAccess.
          const badDoc = yield* Effect.flip(
            findDocAccessForUser({
              workspaceId: team.workspaceId,
              userId: member,
              docId: "not-a-uuid",
            }),
          );
          assert.instanceOf(badDoc, NoDocAccess);

          const otherPrivate = yield* Effect.flip(
            findDocAccessForUser({
              workspaceId: team.workspaceId,
              userId: member,
              docId: created.id,
            }),
          );
          assert.instanceOf(otherPrivate, NoDocAccess);
        }),
      ),
    timeout,
  );
});

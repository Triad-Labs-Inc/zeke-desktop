import { assert, describe, it } from "@effect/vitest";
import { mobileBundleId } from "@zeke/shared/desktopSignIn";
import { type DocKind, docKinds as allDocKinds } from "@zeke/shared/docRules";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf } from "../src/Database.ts";
import {
  countInboxUnread,
  createDoc,
  createDocComment,
  createDocInSpace,
  createSpace,
  listDocBlocks,
  listDocChanges,
  listDocs,
  listDocVersions,
  listPushRecipientsForDocComment,
  listSpaceDocs,
  listWorkspaceInbox,
  projectDocBlocks,
  registerPushDevice,
  searchWorkspace,
  setSpaceMember,
} from "../src/index.ts";
import { sessions } from "../src/schema.ts";
import { makeSpaceTeam } from "./spaceFixtures.ts";
import {
  atDisposablePlanDatabase,
  atLocalDatabase,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * Decks and workbooks (`docs.kind` `slides`, `sheets`) against the real
 * local Postgres: their comments reach only the Inbox and the phones of
 * clients that asked for their kind, and a kind with no reader yet keeps
 * its versions while its readable copy stays empty.
 */

/** Registers a phone for `userId` under a new live session, naming `docKinds` when given. */
const registerPhone = (userId: string, docKinds?: ReadonlyArray<DocKind>) =>
  Effect.gen(function* () {
    const sessionId = `sess_${crypto.randomUUID()}`;
    yield* drizzleOf(yield* Database)
      .insert(sessions)
      .values({
        id: sessionId,
        userId,
        token: `tok_${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
      });
    const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const device = {
      sessionId,
      platform: "ios" as const,
      token,
      environment: "production" as const,
      bundleId: mobileBundleId,
    };
    yield* registerPushDevice(userId, { ...device, docKinds: docKinds ?? ["doc"] });
    return device;
  });

/** A Space with Edda (editor, who owns a prose doc and a workbook in it) and Cora (commenter). */
const spaceWithBoth = Effect.gen(function* () {
  const team = yield* makeSpaceTeam("Kindly");
  const edda = yield* team.add("Edda");
  const cora = yield* team.add("Cora");
  const { space } = yield* createSpace(yield* team.memberOf(edda), { name: "Finance" });
  const eddaSpace = yield* team.spaceOf(edda, space.id);
  yield* setSpaceMember(eddaSpace, { userId: cora, role: "comment" });
  const { doc: prose } = yield* createDocInSpace(eddaSpace, { title: "Notes" });
  const { doc: book } = yield* createDocInSpace(eddaSpace, { title: "Budget", kind: "sheets" });
  return { team, edda, cora, prose, book };
});

describe("a workbook's comments", () => {
  it.live(
    "show in the Inbox and its unread count only for a client that asked for workbooks",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, edda, cora, prose, book } = yield* spaceWithBoth;
          yield* createDocComment(yield* team.docOf(cora, prose.id), {
            body: "On the notes",
            quote: "Budget",
          });
          yield* createDocComment(yield* team.docOf(cora, book.id), {
            body: "On the budget",
            quote: "Budget",
          });
          const member = yield* team.memberOf(edda);
          const docIdsFor = (docKinds: ReadonlyArray<DocKind>) =>
            Effect.map(
              listWorkspaceInbox(member, {
                filter: "all",
                unreadsOnly: false,
                includeDocs: true,
                includePublicDocLinks: true,
                includeSavedReminders: false,
                limit: 10,
                docKinds,
              }),
              (page) => ({
                docIds: page.items
                  .flatMap((item) => (item.kind === "doc_comment" ? [item.docId] : []))
                  .toSorted(),
                unreadCount: page.unreadCount,
              }),
            );

          assert.deepStrictEqual(yield* docIdsFor(["doc"]), {
            docIds: [prose.id],
            unreadCount: 1,
          });
          assert.deepStrictEqual(yield* docIdsFor(["doc", "slides", "sheets"]), {
            docIds: [prose.id, book.id].toSorted(),
            unreadCount: 2,
          });
          assert.deepStrictEqual(yield* docIdsFor(["sheets"]), {
            docIds: [book.id],
            unreadCount: 1,
          });
          const counts = {
            prose: yield* countInboxUnread(member, {
              includeDocs: true,
              includePublicDocLinks: true,
              includeSavedReminders: false,
              docKinds: ["doc"],
            }),
            all: yield* countInboxUnread(member, {
              includeDocs: true,
              includePublicDocLinks: true,
              includeSavedReminders: false,
              docKinds: ["doc", "sheets"],
            }),
          };
          assert.deepStrictEqual(counts, { prose: 1, all: 2 });
        }),
      ),
    timeout,
  );

  it.live(
    "push only to phones whose app named workbooks when it registered",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, edda, cora, prose, book } = yield* spaceWithBoth;
          const eddaPhone = yield* registerPhone(edda);
          const recipientsOf = (docId: string, commentId: string) =>
            Effect.map(
              listPushRecipientsForDocComment({
                workspaceId: team.workspaceId,
                docId,
                commentId,
                replyId: null,
                userIds: [edda],
              }),
              (pushed) => (pushed?.recipients ?? []).map((recipient) => recipient.userId),
            );
          const onBook = yield* createDocComment(yield* team.docOf(cora, book.id), {
            body: "Budget question",
            quote: "Budget",
          });
          const onProse = yield* createDocComment(yield* team.docOf(cora, prose.id), {
            body: "Notes question",
            quote: "Budget",
          });
          // A phone registered without kinds, as the mobile app does: prose only.
          assert.deepStrictEqual(yield* recipientsOf(book.id, onBook.comment.id), []);
          assert.deepStrictEqual(yield* recipientsOf(prose.id, onProse.comment.id), [edda]);

          // Registering again naming workbooks reaches the same phone for both.
          yield* registerPushDevice(edda, { ...eddaPhone, docKinds: ["doc", "sheets"] });
          assert.deepStrictEqual(yield* recipientsOf(book.id, onBook.comment.id), [edda]);
          assert.deepStrictEqual(yield* recipientsOf(prose.id, onProse.comment.id), [edda]);

          // A second phone of hers that opens decks only never gets a prose push.
          yield* registerPhone(edda, ["slides"]);
          const pushed = yield* listPushRecipientsForDocComment({
            workspaceId: team.workspaceId,
            docId: prose.id,
            commentId: onProse.comment.id,
            replyId: null,
            userIds: [edda],
          });
          assert.deepStrictEqual(
            pushed?.recipients.map((recipient) => recipient.devices.length),
            [1],
          );
        }),
      ),
    timeout,
  );
});

describe("projecting a kind with no reader yet", () => {
  it.live(
    "keeps versions, moves the edit time, writes no blocks or changes, and refuses another kind",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, edda, book } = yield* spaceWithBoth;
          const access = yield* team.docOf(edda, book.id);
          const project = (input: {
            readonly editedAt: Date;
            readonly snapshot: Uint8Array;
            readonly kind?: DocKind;
            readonly formatVersion?: number;
          }) =>
            projectDocBlocks({
              workspaceId: team.workspaceId,
              docId: book.id,
              formatVersion: input.formatVersion ?? 1,
              kind: input.kind ?? "sheets",
              blocks: [],
              editedAt: input.editedAt,
              editedByUserId: edda,
              snapshot: input.snapshot,
              versionMinIntervalMs: 0,
            });
          const first = new Uint8Array([1, 2, 3]);
          const second = new Uint8Array([4, 5, 6]);
          const later = new Date(Date.now() + 60_000);

          const projected = yield* project({ editedAt: later, snapshot: first });
          assert.strictEqual(projected.kind, "unchanged");
          // Edda is the first editor named: everyone who has the doc hears of it.
          assert.include(projected.kind === "unchanged" ? projected.editorChangedFor : [], edda);
          // The same snapshot again keeps nothing new: no loop of versions.
          assert.strictEqual(
            (yield* project({ editedAt: later, snapshot: first })).kind,
            "unchanged",
          );
          const evenLater = new Date(later.getTime() + 60_000);
          assert.strictEqual(
            (yield* project({ editedAt: evenLater, snapshot: second })).kind,
            "unchanged",
          );
          // An older snapshot after a newer one is stale and keeps nothing.
          assert.deepStrictEqual(yield* project({ editedAt: later, snapshot: first }), {
            kind: "stale",
          });
          // A room read as another kind, or at a format the kind does not know, writes nothing.
          assert.deepStrictEqual(
            yield* project({
              editedAt: new Date(evenLater.getTime() + 1),
              snapshot: first,
              kind: "doc",
            }),
            { kind: "wrong_kind" },
          );
          assert.deepStrictEqual(
            yield* project({
              editedAt: new Date(evenLater.getTime() + 1),
              snapshot: first,
              formatVersion: 2,
            }),
            { kind: "unsupported_format" },
          );

          const versions = yield* listDocVersions(access);
          assert.deepStrictEqual(
            versions.map((version) => version.versionNumber),
            [2, 1],
          );
          assert.deepStrictEqual(yield* listDocBlocks(access), []);
          assert.deepStrictEqual(yield* listDocChanges(access), []);
        }),
      ),
    timeout,
  );
});

describe("a doc of a kind only a newer server knows", () => {
  it.live(
    "is in no list, search or Inbox, even for a client that opens every kind this one knows",
    () =>
      // Disposable clone: this test drops `docs_kind_check`, so it must not reuse the worker DB.
      atDisposablePlanDatabase(
        Effect.gen(function* () {
          const { team, edda, cora, prose, book } = yield* spaceWithBoth;
          const own = yield* createDoc(yield* team.memberOf(edda), { title: "Budget draft" });
          yield* createDocComment(yield* team.docOf(cora, book.id), {
            body: "On the budget",
            quote: "Budget",
          });
          yield* createDocComment(yield* team.docOf(cora, prose.id), {
            body: "On the notes",
            quote: "Notes",
          });
          const member = yield* team.memberOf(edda);
          const space = yield* team.spaceOf(edda, book.spaceId ?? "");
          const seen = Effect.gen(function* () {
            const listed = yield* listDocs(member, { kinds: allDocKinds });
            const inSpace = yield* listSpaceDocs(space, { kinds: allDocKinds });
            const found = yield* searchWorkspace(member, {
              tab: "docs",
              text: "budget",
              hasFile: false,
              hasLink: false,
              fileType: "all",
              sort: "newest",
              limit: 10,
              docKinds: allDocKinds,
            });
            const inbox = yield* listWorkspaceInbox(member, {
              filter: "all",
              unreadsOnly: false,
              includeDocs: true,
              includePublicDocLinks: true,
              includeSavedReminders: false,
              limit: 10,
              docKinds: allDocKinds,
            });
            return {
              listed: listed.docs.map((doc) => doc.id).toSorted(),
              inSpace: inSpace.map((doc) => doc.id).toSorted(),
              found: found.hits
                .flatMap((hit) => (hit.kind === "doc" ? [hit.docId] : []))
                .toSorted(),
              inbox: inbox.items.flatMap((item) =>
                item.kind === "doc_comment" ? [item.docId] : [],
              ),
              unread: inbox.unreadCount,
            };
          });
          assert.deepStrictEqual(yield* seen, {
            listed: [own.id, prose.id, book.id].toSorted(),
            inSpace: [prose.id, book.id].toSorted(),
            found: [own.id, book.id].toSorted(),
            inbox: [prose.id, book.id],
            unread: 2,
          });
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(sql`alter table docs drop constraint docs_kind_check`);
          yield* drizzle.execute(
            sql`update docs set kind = 'hologram' where id in (${own.id}, ${book.id})`,
          );
          assert.deepStrictEqual(yield* seen, {
            listed: [prose.id],
            inSpace: [prose.id],
            found: [],
            inbox: [prose.id],
            unread: 1,
          });
        }),
      ),
    planTestTimeout,
  );
});

import { assert, describe, it } from "@effect/vitest";
import { mobileBundleId } from "@zeke/shared/desktopSignIn";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  createChannel,
  createDoc,
  createDocComment,
  createDocFolder,
  createDocInSpace,
  createSpace,
  createWorkspace,
  Database,
  deleteDoc,
  DocNotShareable,
  DocRoleNotAllowed,
  findDocAccess,
  findDocAccessForUser,
  findSpaceAccess,
  findWorkspaceMember,
  getDoc,
  listDocComments,
  listDocs,
  listSpaceDocs,
  listPushRecipientsForDocComment,
  listWorkspaceInbox,
  makeDocPrivate,
  moveDocToFolder,
  moveDocToSpace,
  NoDocAccess,
  projectDocBlocks,
  raiseDocFormat,
  readDocRolesOnDocs,
  registerPushDevice,
  readPublicDocByToken,
  removeSpaceMember,
  renameDoc,
  searchWorkspace,
  setDocPublicLink,
  setSpaceMember,
  shareDoc,
  SpaceRoleNotAllowed,
  unshareDoc,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { findDocCommentAudienceUserIds } from "../src/docComments.ts";
import { docAccess, docPublicLinks, sessions } from "../src/schema.ts";
import { makeSpaceTeam } from "./spaceFixtures.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/** Registers a phone for `userId` under a new live session. */
const registerPhone = (userId: string) =>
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
    yield* registerPushDevice(userId, {
      sessionId,
      platform: "ios",
      token: Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join(""),
      environment: "production",
      bundleId: mobileBundleId,
      docKinds: ["doc"],
    });
  });

const docInboxOf = (member: WorkspaceMember) =>
  Effect.map(
    listWorkspaceInbox(member, {
      filter: "all",
      unreadsOnly: false,
      includeDocs: true,
      includePublicDocLinks: false,
      includeSavedReminders: false,
      docKinds: ["doc"],
      limit: 10,
    }),
    (inbox) => inbox.items.filter((item) => item.kind === "doc_comment"),
  );

const setupSpaceMatrix = () =>
  Effect.gen(function* () {
    const { workspaceId, owner, memberOf, add, spaceOf, docOf } = yield* makeSpaceTeam("Fernhill");
    const searchDocs = (userId: string, text: string) =>
      Effect.gen(function* () {
        const member = yield* memberOf(userId);
        const result = yield* searchWorkspace(member, {
          tab: "docs",
          text,
          hasFile: false,
          hasLink: false,
          fileType: "all",
          sort: "newest",
          limit: 20,
        });
        return result.hits.flatMap((hit) => (hit.kind === "doc" ? [hit] : []));
      });

    const adminNonMember = yield* add("Admin", "admin");
    const spaceCreator = yield* add("SpaceCreator");
    const editor = yield* add("Editor");
    const secondEditor = yield* add("SecondEditor");
    const commenter = yield* add("Commenter");
    const viewer = yield* add("Viewer");
    const nonMember = yield* add("NonMember");
    const removedMember = yield* add("Removed");

    const { space } = yield* createSpace(yield* memberOf(spaceCreator), { name: "Engineering" });
    const creatorSpace = yield* spaceOf(spaceCreator, space.id);
    yield* setSpaceMember(creatorSpace, { userId: editor, role: "edit" });
    yield* setSpaceMember(creatorSpace, { userId: secondEditor, role: "edit" });
    yield* setSpaceMember(creatorSpace, { userId: commenter, role: "comment" });
    yield* setSpaceMember(creatorSpace, { userId: viewer, role: "view" });
    yield* setSpaceMember(creatorSpace, { userId: removedMember, role: "edit" });

    const { doc: mainDoc } = yield* createDocInSpace(yield* spaceOf(editor, space.id), {
      title: "Quantum Architecture",
    });
    const { doc: removedOwnersDoc } = yield* createDocInSpace(
      yield* spaceOf(removedMember, space.id),
      { title: "Quantum Legacy" },
    );
    yield* projectDocBlocks({
      kind: "doc",
      workspaceId,
      docId: mainDoc.id,
      formatVersion: 1,
      editedAt: new Date(),
      blocks: [{ blockId: "b1", kind: "paragraph", text: "superconductor roadmap" }],
    });
    yield* projectDocBlocks({
      kind: "doc",
      workspaceId,
      docId: removedOwnersDoc.id,
      formatVersion: 1,
      editedAt: new Date(),
      blocks: [{ blockId: "b2", kind: "paragraph", text: "superconductor legacy" }],
    });

    const staleRemovedAccess = yield* docOf(removedMember, removedOwnersDoc.id);
    yield* removeSpaceMember(yield* spaceOf(editor, space.id), { userId: removedMember });

    const activeMembers = [
      { userId: spaceCreator, role: "edit" as const },
      { userId: editor, role: "edit" as const },
      { userId: secondEditor, role: "edit" as const },
      { userId: commenter, role: "comment" as const },
      { userId: viewer, role: "view" as const },
    ];
    const blockedUsers = [nonMember, adminNonMember, owner, removedMember];

    return {
      workspaceId,
      owner,
      adminNonMember,
      spaceCreator,
      editor,
      secondEditor,
      commenter,
      viewer,
      nonMember,
      removedMember,
      space,
      creatorSpace,
      mainDoc,
      removedOwnersDoc,
      staleRemovedAccess,
      activeMembers,
      blockedUsers,
      memberOf,
      spaceOf,
      docOf,
      searchDocs,
    };
  });

describe("Space document access role matrix", () => {
  it.live(
    "open and list: grants Space role to members and blocks non-members and removed owners",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const m = yield* setupSpaceMatrix();
          for (const { userId, role } of m.activeMembers) {
            const access = yield* m.docOf(userId, m.mainDoc.id);
            assert.strictEqual(access.docRole, role);
            assert.strictEqual(access.spaceId, m.space.id);
            assert.strictEqual(access.docKind, "doc");
            assert.isTrue(access.isShared);
            const details = yield* getDoc(access);
            assert.strictEqual(details.role, role);
            assert.strictEqual(details.spaceId, m.space.id);
            assert.deepStrictEqual(details.entries, []);
            assert.isNull(details.publicLink);
            assert.isTrue(details.isShared);
            const spaceDocs = yield* listSpaceDocs(yield* m.spaceOf(userId, m.space.id));
            assert.deepStrictEqual(
              spaceDocs.map((d) => d.id).toSorted(),
              [m.mainDoc.id, m.removedOwnersDoc.id].toSorted(),
            );
            assert.include(
              (yield* listDocs(yield* m.memberOf(userId))).docs.map((d) => d.id),
              m.mainDoc.id,
            );
          }

          for (const blocked of m.blockedUsers) {
            assert.instanceOf(yield* m.docOf(blocked, m.mainDoc.id).pipe(Effect.flip), NoDocAccess);
            assert.instanceOf(
              yield* m.docOf(blocked, m.removedOwnersDoc.id).pipe(Effect.flip),
              NoDocAccess,
            );
            assert.instanceOf(
              yield* findDocAccessForUser({
                workspaceId: m.workspaceId,
                userId: blocked,
                docId: m.mainDoc.id,
              }).pipe(Effect.flip),
              NoDocAccess,
            );
            assert.deepStrictEqual((yield* listDocs(yield* m.memberOf(blocked))).docs, []);
          }

          // Stale DocAccess held by a removed member fails on every write.
          assert.instanceOf(
            yield* renameDoc(m.staleRemovedAccess, { title: "Nope" }).pipe(Effect.flip),
            NoDocAccess,
          );
          assert.instanceOf(
            yield* createDocComment(m.staleRemovedAccess, { body: "Nope", quote: "" }).pipe(
              Effect.flip,
            ),
            NoDocAccess,
          );
          assert.instanceOf(
            yield* makeDocPrivate(m.staleRemovedAccess).pipe(Effect.flip),
            NoDocAccess,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "search: reaches Space documents for members only, with each member's Space role",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const m = yield* setupSpaceMatrix();
          for (const { userId, role } of m.activeMembers) {
            const hits = yield* m.searchDocs(userId, "superconductor");
            const hit = hits.find((h) => h.docId === m.mainDoc.id);
            assert.isDefined(hit);
            assert.strictEqual(hit?.role, role);
            assert.strictEqual(hit?.spaceId, m.space.id);
            assert.strictEqual(hit?.docKind, "doc");
            assert.isTrue(hit?.isShared);
          }
          for (const blocked of m.blockedUsers) {
            assert.deepStrictEqual(yield* m.searchDocs(blocked, "superconductor"), []);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "comment and inbox: allows edit/comment members and excludes viewers",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const m = yield* setupSpaceMatrix();
          const comment = yield* createDocComment(yield* m.docOf(m.commenter, m.mainDoc.id), {
            body: "Looks good",
            quote: "roadmap",
            mentionedUserIds: [m.spaceCreator, m.viewer],
          });
          assert.deepStrictEqual(
            comment.notifyUserIds,
            [m.spaceCreator, m.editor, m.secondEditor, m.commenter].toSorted(),
          );
          assert.isFalse(comment.inboxUserIds.includes(m.viewer));
          assert.isTrue(comment.inboxUserIds.includes(m.spaceCreator));
          assert.isTrue(comment.inboxUserIds.includes(m.editor));

          const creatorInbox = yield* listWorkspaceInbox(yield* m.memberOf(m.spaceCreator), {
            filter: "all",
            unreadsOnly: false,
            includeDocs: true,
            includePublicDocLinks: false,
            includeSavedReminders: false,
            docKinds: ["doc"],
            limit: 10,
          });
          assert.isTrue(creatorInbox.items.some((item) => item.kind === "doc_comment"));
          const viewerInbox = yield* listWorkspaceInbox(yield* m.memberOf(m.viewer), {
            filter: "all",
            unreadsOnly: false,
            includeDocs: true,
            includePublicDocLinks: false,
            includeSavedReminders: false,
            docKinds: ["doc"],
            limit: 10,
          });
          assert.isFalse(viewerInbox.items.some((item) => item.kind === "doc_comment"));

          assert.instanceOf(
            yield* listDocComments(yield* m.docOf(m.viewer, m.mainDoc.id)).pipe(Effect.flip),
            DocRoleNotAllowed,
          );
          assert.instanceOf(
            yield* createDocComment(yield* m.docOf(m.viewer, m.mainDoc.id), {
              body: "Viewer comment",
              quote: "",
            }).pipe(Effect.flip),
            DocRoleNotAllowed,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "edit: allows Space editors and denies downgraded doc owners, commenters, and viewers",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const m = yield* setupSpaceMatrix();
          const renamed = yield* renameDoc(yield* m.docOf(m.spaceCreator, m.mainDoc.id), {
            title: "Quantum Architecture v2",
          });
          assert.strictEqual(renamed.doc.title, "Quantum Architecture v2");
          assert.deepStrictEqual(
            renamed.affectedUserIds,
            [m.spaceCreator, m.editor, m.secondEditor, m.commenter, m.viewer].toSorted(),
          );
          yield* raiseDocFormat(yield* m.docOf(m.editor, m.mainDoc.id), 2);

          for (const readOnly of [m.commenter, m.viewer]) {
            const access = yield* m.docOf(readOnly, m.mainDoc.id);
            assert.instanceOf(
              yield* renameDoc(access, { title: "Blocked" }).pipe(Effect.flip),
              DocRoleNotAllowed,
            );
            assert.instanceOf(
              yield* raiseDocFormat(access, 3).pipe(Effect.flip),
              DocRoleNotAllowed,
            );
          }

          // Downgrading the doc's owner to view removes their edit and comment ability.
          yield* setSpaceMember(m.creatorSpace, { userId: m.editor, role: "view" });
          const downgraded = yield* m.docOf(m.editor, m.mainDoc.id);
          assert.strictEqual(downgraded.docRole, "view");
          assert.isTrue(downgraded.isOwner);
          assert.instanceOf(
            yield* renameDoc(downgraded, { title: "Cannot edit" }).pipe(Effect.flip),
            DocRoleNotAllowed,
          );
          assert.instanceOf(
            yield* createDocComment(downgraded, { body: "No comment", quote: "" }).pipe(
              Effect.flip,
            ),
            DocRoleNotAllowed,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "delete: allows doc owner or Space creator while in Space, and refuses everyone else",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const m = yield* setupSpaceMatrix();
          for (const blocked of m.blockedUsers) {
            assert.instanceOf(
              yield* deleteDoc(yield* m.memberOf(blocked), m.mainDoc.id).pipe(Effect.flip),
              NoDocAccess,
            );
            assert.instanceOf(
              yield* deleteDoc(yield* m.memberOf(blocked), m.removedOwnersDoc.id).pipe(Effect.flip),
              NoDocAccess,
            );
          }
          // Another Space editor (even a workspace admin who is a Space editor) cannot delete another's doc.
          assert.instanceOf(
            yield* deleteDoc(yield* m.memberOf(m.secondEditor), m.mainDoc.id).pipe(Effect.flip),
            WorkspaceRoleNotAllowed,
          );
          yield* setSpaceMember(m.creatorSpace, { userId: m.adminNonMember, role: "edit" });
          assert.instanceOf(
            yield* deleteDoc(yield* m.memberOf(m.adminNonMember), m.mainDoc.id).pipe(Effect.flip),
            WorkspaceRoleNotAllowed,
          );
          assert.instanceOf(
            yield* deleteDoc(yield* m.memberOf(m.commenter), m.mainDoc.id).pipe(Effect.flip),
            WorkspaceRoleNotAllowed,
          );
          assert.instanceOf(
            yield* deleteDoc(yield* m.memberOf(m.viewer), m.mainDoc.id).pipe(Effect.flip),
            WorkspaceRoleNotAllowed,
          );

          // Space creator (even if downgraded to view) can still delete a Space doc while a member.
          yield* setSpaceMember(yield* m.spaceOf(m.editor, m.space.id), {
            userId: m.spaceCreator,
            role: "view",
          });
          const deletedByCreator = yield* deleteDoc(
            yield* m.memberOf(m.spaceCreator),
            m.removedOwnersDoc.id,
          );
          assert.strictEqual(deletedByCreator.id, m.removedOwnersDoc.id);

          // Doc owner while in the Space can delete their own doc.
          const deletedByOwner = yield* deleteDoc(yield* m.memberOf(m.editor), m.mainDoc.id);
          assert.strictEqual(deletedByOwner.id, m.mainDoc.id);
        }),
      ),
    timeout,
  );
});

describe("Space comment audience, Inbox and pushes", () => {
  it.live(
    "reach Space members who can comment, never viewers or removed members",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const m = yield* setupSpaceMatrix();
          const drizzle = drizzleOf(yield* Database);
          for (const userId of [m.editor, m.commenter, m.viewer, m.removedMember]) {
            yield* registerPhone(userId);
          }

          // `editor` owns the doc; the creator comments and mentions the rest.
          const created = yield* createDocComment(yield* m.docOf(m.spaceCreator, m.mainDoc.id), {
            body: "Please review",
            quote: "roadmap",
            mentionedUserIds: [m.commenter, m.viewer, m.removedMember],
          });
          assert.deepStrictEqual(created.inboxUserIds, [m.editor, m.commenter].toSorted());
          assert.deepStrictEqual(
            yield* findDocCommentAudienceUserIds(drizzle, yield* m.docOf(m.editor, m.mainDoc.id)),
            [m.spaceCreator, m.editor, m.secondEditor, m.commenter].toSorted(),
          );

          const pushedTo = Effect.map(
            listPushRecipientsForDocComment({
              workspaceId: m.workspaceId,
              docId: m.mainDoc.id,
              commentId: created.comment.id,
              replyId: null,
              userIds: [...created.inboxUserIds, m.viewer, m.removedMember],
            }),
            (pushed) => (pushed?.recipients ?? []).map((recipient) => recipient.userId).toSorted(),
          );
          assert.deepStrictEqual(yield* pushedTo, [m.editor, m.commenter].toSorted());
          assert.lengthOf(yield* docInboxOf(yield* m.memberOf(m.commenter)), 1);
          assert.lengthOf(yield* docInboxOf(yield* m.memberOf(m.viewer)), 0);
          assert.lengthOf(yield* docInboxOf(yield* m.memberOf(m.removedMember)), 0);

          // Removing the commenter from the Space ends their Inbox item and pushes.
          yield* removeSpaceMember(m.creatorSpace, { userId: m.commenter });
          assert.deepStrictEqual(
            yield* findDocCommentAudienceUserIds(drizzle, yield* m.docOf(m.editor, m.mainDoc.id)),
            [m.spaceCreator, m.editor, m.secondEditor].toSorted(),
          );
          assert.deepStrictEqual(yield* pushedTo, [m.editor]);
          assert.lengthOf(yield* docInboxOf(yield* m.memberOf(m.commenter)), 0);
          assert.lengthOf(yield* docInboxOf(yield* m.memberOf(m.editor)), 1);
        }),
      ),
    timeout,
  );
});

describe("Moving docs into Spaces, making Space docs private, and document kinds", () => {
  it.live(
    "requires doc owner + Space edit role to move, strips doc_access and public links atomically, and restores privacy via makeDocPrivate",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const m = yield* setupSpaceMatrix();
          const drizzle = drizzleOf(yield* Database);

          // Commenter and viewer cannot move their own docs into a Space where they lack edit.
          const commenterDoc = yield* createDoc(yield* m.memberOf(m.commenter), {
            title: "Commenter Private",
          });
          assert.instanceOf(
            yield* moveDocToSpace(
              yield* m.docOf(m.commenter, commenterDoc.id),
              yield* m.spaceOf(m.commenter, m.space.id),
            ).pipe(Effect.flip),
            SpaceRoleNotAllowed,
          );
          const viewerDoc = yield* createDoc(yield* m.memberOf(m.viewer), {
            title: "Viewer Private",
          });
          assert.instanceOf(
            yield* moveDocToSpace(
              yield* m.docOf(m.viewer, viewerDoc.id),
              yield* m.spaceOf(m.viewer, m.space.id),
            ).pipe(Effect.flip),
            SpaceRoleNotAllowed,
          );

          // A shared editor who does not own the doc cannot move it into a Space.
          const folder = yield* createDocFolder(yield* m.memberOf(m.editor), { name: "Drafts" });
          const created = yield* createDoc(yield* m.memberOf(m.editor), {
            title: "Launch Plan",
            folderId: folder.id,
          });
          const editorDoc = yield* m.docOf(m.editor, created.id);
          yield* shareDoc(editorDoc, {
            target: { kind: "user", userId: m.nonMember },
            role: "edit",
          });
          yield* shareDoc(editorDoc, {
            target: { kind: "user", userId: m.spaceCreator },
            role: "edit",
          });
          assert.instanceOf(
            yield* moveDocToSpace(yield* m.docOf(m.spaceCreator, created.id), m.creatorSpace).pipe(
              Effect.flip,
            ),
            DocRoleNotAllowed,
          );

          const linkOn = yield* setDocPublicLink(editorDoc, true);
          const token = linkOn.doc.publicLink?.token ?? "";
          assert.isNotEmpty(token);
          assert.isNotNull(yield* readPublicDocByToken(token));

          // Move into Space: removes doc_access and public link atomically.
          const moved = yield* moveDocToSpace(editorDoc, yield* m.spaceOf(m.editor, m.space.id));
          assert.strictEqual(moved.doc.spaceId, m.space.id);
          assert.isTrue(moved.doc.isShared);
          assert.isFalse(moved.doc.hasPublicLink);
          assert.isNull(moved.doc.publicLink);
          assert.isNull(moved.doc.folderId);
          assert.deepStrictEqual(moved.doc.entries, []);
          assert.deepStrictEqual(
            moved.affectedUserIds,
            [
              m.spaceCreator,
              m.editor,
              m.secondEditor,
              m.commenter,
              m.viewer,
              m.nonMember,
            ].toSorted(),
          );

          assert.deepStrictEqual(
            yield* drizzle
              .select({ id: docAccess.id })
              .from(docAccess)
              .where(sql`${docAccess.docId} = ${created.id}::uuid`),
            [],
          );
          assert.deepStrictEqual(
            yield* drizzle
              .select({ docId: docPublicLinks.docId })
              .from(docPublicLinks)
              .where(sql`${docPublicLinks.docId} = ${created.id}::uuid`),
            [],
          );
          assert.isNull(yield* readPublicDocByToken(token));
          assert.instanceOf(yield* m.docOf(m.nonMember, created.id).pipe(Effect.flip), NoDocAccess);
          assert.strictEqual((yield* m.docOf(m.commenter, created.id)).docRole, "comment");

          // Per-doc sharing, public links and folders are refused.
          const inSpace = yield* m.docOf(m.editor, created.id);
          assert.instanceOf(
            yield* shareDoc(inSpace, {
              target: { kind: "user", userId: m.nonMember },
              role: "view",
            }).pipe(Effect.flip),
            DocNotShareable,
          );
          assert.instanceOf(
            yield* unshareDoc(inSpace, { target: { kind: "user", userId: m.nonMember } }).pipe(
              Effect.flip,
            ),
            DocNotShareable,
          );
          assert.instanceOf(
            yield* setDocPublicLink(inSpace, true).pipe(Effect.flip),
            DocNotShareable,
          );
          assert.isFalse((yield* setDocPublicLink(inSpace, false)).changed);
          assert.instanceOf(
            yield* moveDocToFolder(inSpace, { folderId: folder.id }).pipe(Effect.flip),
            DocNotShareable,
          );

          // makeDocPrivate takes it out of the Space in one write; it left its folder on the move.
          const madePrivate = yield* makeDocPrivate(inSpace);
          assert.isNull(madePrivate.doc.spaceId);
          assert.isFalse(madePrivate.doc.isShared);
          assert.isNull(madePrivate.doc.folderId);
          assert.deepStrictEqual(
            madePrivate.affectedUserIds,
            [m.spaceCreator, m.editor, m.secondEditor, m.commenter, m.viewer].toSorted(),
          );
          assert.instanceOf(yield* m.docOf(m.commenter, created.id).pipe(Effect.flip), NoDocAccess);
        }),
      ),
    timeout,
  );

  it.live(
    "stores doc, slides and sheets kinds and refuses public links on slides/sheets",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const owner = yield* insertUser("Owner");
          const workspace = yield* createWorkspace({ name: "Studio", userId: owner });
          const member = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: owner });
          const { space } = yield* createSpace(member, { name: "Decks" });
          const spaceAccess = yield* findSpaceAccess(member, space.id);

          const prose = yield* createDoc(member, { title: "Alpha Note" });
          const deck = yield* createDoc(member, { title: "Alpha Deck", kind: "slides" });
          const sheet = yield* createDocInSpace(spaceAccess, {
            title: "Alpha Budget",
            kind: "sheets",
          });
          assert.strictEqual(prose.kind, "doc");
          assert.strictEqual(deck.kind, "slides");
          assert.strictEqual(sheet.doc.kind, "sheets");

          assert.strictEqual((yield* findDocAccess(member, deck.id)).docKind, "slides");
          assert.strictEqual((yield* findDocAccess(member, sheet.doc.id)).docKind, "sheets");

          assert.instanceOf(
            yield* setDocPublicLink(yield* findDocAccess(member, deck.id), true).pipe(Effect.flip),
            DocNotShareable,
          );
          assert.instanceOf(
            yield* setDocPublicLink(yield* findDocAccess(member, sheet.doc.id), true).pipe(
              Effect.flip,
            ),
            DocNotShareable,
          );

          // Turning a link off where none can exist changes nothing; it is not refused.
          for (const docId of [deck.id, sheet.doc.id]) {
            const off = yield* setDocPublicLink(yield* findDocAccess(member, docId), false);
            assert.isFalse(off.changed);
            assert.isFalse(off.doc.hasPublicLink);
          }
        }),
      ),
    timeout,
  );
  it.live(
    "moves a doc between Spaces in one write, owner only, into a Space where they edit",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const t = yield* makeSpaceTeam("Bramble");
          const creatorA = yield* t.add("CreatorA");
          const creatorB = yield* t.add("CreatorB");
          const docOwner = yield* t.add("DocOwner");
          const both = yield* t.add("Both");
          const onlyA = yield* t.add("OnlyA");
          const nonOwner = yield* t.add("NonOwner");

          const { space: spaceA } = yield* createSpace(yield* t.memberOf(creatorA), {
            name: "Alpha",
          });
          const { space: spaceB } = yield* createSpace(yield* t.memberOf(creatorB), {
            name: "Beta",
          });
          const { space: viewOnly } = yield* createSpace(yield* t.memberOf(creatorB), {
            name: "Gamma",
          });
          const asCreatorA = yield* t.spaceOf(creatorA, spaceA.id);
          const asCreatorB = yield* t.spaceOf(creatorB, spaceB.id);
          yield* setSpaceMember(asCreatorA, { userId: docOwner, role: "edit" });
          yield* setSpaceMember(asCreatorA, { userId: both, role: "edit" });
          yield* setSpaceMember(asCreatorA, { userId: onlyA, role: "comment" });
          yield* setSpaceMember(asCreatorA, { userId: nonOwner, role: "edit" });
          yield* setSpaceMember(asCreatorB, { userId: docOwner, role: "edit" });
          yield* setSpaceMember(asCreatorB, { userId: both, role: "view" });
          yield* setSpaceMember(asCreatorB, { userId: nonOwner, role: "edit" });
          yield* setSpaceMember(yield* t.spaceOf(creatorB, viewOnly.id), {
            userId: docOwner,
            role: "view",
          });

          const { doc } = yield* createDocInSpace(yield* t.spaceOf(docOwner, spaceA.id), {
            title: "Roadmap",
          });
          // The owner keeps only `view` in the Space the doc leaves.
          yield* setSpaceMember(asCreatorA, { userId: docOwner, role: "view" });

          // Someone else who edits both Spaces cannot move the owner's doc.
          assert.instanceOf(
            yield* moveDocToSpace(
              yield* t.docOf(nonOwner, doc.id),
              yield* t.spaceOf(nonOwner, spaceB.id),
            ).pipe(Effect.flip),
            DocRoleNotAllowed,
          );
          // The owner cannot move it into a Space where they only view.
          assert.instanceOf(
            yield* moveDocToSpace(
              yield* t.docOf(docOwner, doc.id),
              yield* t.spaceOf(docOwner, viewOnly.id),
            ).pipe(Effect.flip),
            SpaceRoleNotAllowed,
          );
          assert.strictEqual((yield* t.docOf(onlyA, doc.id)).docRole, "comment");

          const moved = yield* moveDocToSpace(
            yield* t.docOf(docOwner, doc.id),
            yield* t.spaceOf(docOwner, spaceB.id),
          );
          assert.strictEqual(moved.doc.spaceId, spaceB.id);
          assert.isFalse(moved.ownerInboxChanged);
          assert.deepStrictEqual(
            moved.affectedUserIds,
            [creatorA, creatorB, docOwner, both, onlyA, nonOwner].toSorted(),
          );
          assert.instanceOf(yield* t.docOf(onlyA, doc.id).pipe(Effect.flip), NoDocAccess);
          assert.instanceOf(yield* t.docOf(creatorA, doc.id).pipe(Effect.flip), NoDocAccess);
          assert.strictEqual((yield* t.docOf(both, doc.id)).docRole, "view");
          assert.strictEqual((yield* t.docOf(creatorB, doc.id)).docRole, "edit");
          assert.strictEqual((yield* t.docOf(docOwner, doc.id)).docRole, "edit");
          assert.deepStrictEqual(
            (yield* listSpaceDocs(yield* t.spaceOf(both, spaceA.id))).map((item) => item.id),
            [],
          );
          assert.deepStrictEqual(
            (yield* listSpaceDocs(yield* t.spaceOf(both, spaceB.id))).map((item) => item.id),
            [doc.id],
          );

          // Moving to the Space it is already in changes nothing.
          const again = yield* moveDocToSpace(
            yield* t.docOf(docOwner, doc.id),
            yield* t.spaceOf(docOwner, spaceB.id),
          );
          assert.strictEqual(again.doc.spaceId, spaceB.id);
          assert.strictEqual(again.doc.updatedAt.getTime(), moved.doc.updatedAt.getTime());
          assert.isFalse(again.ownerInboxChanged);
          assert.deepStrictEqual(again.affectedUserIds, []);
          assert.strictEqual((yield* t.docOf(both, doc.id)).docRole, "view");
        }),
      ),
    timeout,
  );

  it.live(
    "keeps decks and sheets outside a Space private to their owner",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const t = yield* makeSpaceTeam("Thistle");
          const owner = yield* t.add("DeckOwner");
          const peer = yield* t.add("Peer");
          const ownerMember = yield* t.memberOf(owner);
          const channel = yield* createChannel(ownerMember, {
            name: "studio",
            visibility: "public",
          });
          const folder = yield* createDocFolder(ownerMember, { name: "Studio" });
          const { space } = yield* createSpace(ownerMember, { name: "Studio Space" });
          yield* setSpaceMember(yield* t.spaceOf(owner, space.id), {
            userId: peer,
            role: "comment",
          });

          for (const kind of ["slides", "sheets"] as const) {
            const created = yield* createDoc(ownerMember, { title: `Private ${kind}`, kind });
            const access = yield* t.docOf(owner, created.id);
            assert.strictEqual(access.docKind, kind);

            assert.instanceOf(
              yield* shareDoc(access, {
                target: { kind: "user", userId: peer },
                role: "view",
              }).pipe(Effect.flip),
              DocNotShareable,
            );
            assert.instanceOf(
              yield* shareDoc(access, {
                target: { kind: "channel", channelId: channel.id },
                role: "view",
              }).pipe(Effect.flip),
              DocNotShareable,
            );
            assert.instanceOf(
              yield* unshareDoc(access, { target: { kind: "user", userId: peer } }).pipe(
                Effect.flip,
              ),
              DocNotShareable,
            );
            assert.instanceOf(
              yield* setDocPublicLink(access, true).pipe(Effect.flip),
              DocNotShareable,
            );
            assert.instanceOf(yield* t.docOf(peer, created.id).pipe(Effect.flip), NoDocAccess);

            // Its owner still opens it and files it in a folder.
            const opened = yield* getDoc(access);
            assert.strictEqual(opened.kind, kind);
            assert.isFalse(opened.isShared);
            const filed = yield* moveDocToFolder(access, { folderId: folder.id });
            assert.strictEqual(filed.folderId, folder.id);

            // Moving it into a Space gives the Space's members their Space role.
            const moved = yield* moveDocToSpace(
              yield* t.docOf(owner, created.id),
              yield* t.spaceOf(owner, space.id),
            );
            assert.strictEqual(moved.doc.spaceId, space.id);
            assert.deepStrictEqual(moved.affectedUserIds, [owner, peer].toSorted());
            assert.strictEqual((yield* t.docOf(peer, created.id)).docRole, "comment");

            const deleted = yield* createDoc(ownerMember, { title: `Gone ${kind}`, kind });
            yield* deleteDoc(ownerMember, deleted.id);
            assert.instanceOf(yield* t.docOf(owner, deleted.id).pipe(Effect.flip), NoDocAccess);
          }
        }),
      ),
    timeout,
  );
});

const idsOf = (docs: ReadonlyArray<{ readonly id: string }>) =>
  docs.map((doc) => doc.id).toSorted();

describe("The doc kinds a client can open, and roles read for Space rooms", () => {
  it.live(
    "lists, lists a Space and searches only the kinds asked for, and reads every member's role on every doc at once",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { owner, memberOf, add, spaceOf, docOf } = yield* makeSpaceTeam("Kinds");
          const ada = yield* memberOf(owner);
          const bea = yield* add("Bea");
          const cal = yield* add("Cal");
          const { space: spaceA } = yield* createSpace(ada, { name: "A" });
          const { space: spaceB } = yield* createSpace(ada, { name: "B" });
          const inA = yield* spaceOf(owner, spaceA.id);
          const inB = yield* spaceOf(owner, spaceB.id);
          yield* setSpaceMember(inA, { userId: bea, role: "edit" });
          yield* setSpaceMember(inA, { userId: cal, role: "edit" });
          yield* setSpaceMember(inB, { userId: cal, role: "view" });
          const prose = (yield* createDocInSpace(inA, { title: "Kindred prose" })).doc;
          const deck = (yield* createDocInSpace(inA, { title: "Kindred deck", kind: "slides" }))
            .doc;
          const book = yield* createDoc(ada, { title: "Kindred book", kind: "sheets" });
          const all = ["doc", "slides", "sheets"] as const;

          assert.deepStrictEqual(idsOf((yield* listDocs(ada, { kinds: ["doc"] })).docs), [
            prose.id,
          ]);
          assert.deepStrictEqual(
            idsOf((yield* listDocs(ada, { kinds: all })).docs),
            [prose.id, deck.id, book.id].toSorted(),
          );
          // Naming no kinds is an older client's: prose docs only.
          assert.deepStrictEqual(idsOf((yield* listDocs(ada)).docs), [prose.id]);
          assert.deepStrictEqual(idsOf(yield* listSpaceDocs(inA)), [prose.id]);
          assert.deepStrictEqual(idsOf(yield* listSpaceDocs(inA, { kinds: ["doc"] })), [prose.id]);
          assert.deepStrictEqual(
            idsOf(yield* listSpaceDocs(inA, { kinds: ["doc", "slides"] })),
            [prose.id, deck.id].toSorted(),
          );
          const proseListed = (yield* listDocs(ada, { kinds: ["doc"] })).docs[0];
          assert.strictEqual(proseListed?.kind, "doc");
          assert.strictEqual(proseListed?.spaceId, spaceA.id);
          assert.isTrue(proseListed?.isShared);

          const search = (docKinds?: ReadonlyArray<"doc" | "slides" | "sheets">) =>
            Effect.map(
              searchWorkspace(ada, {
                tab: "docs",
                text: "kindred",
                hasFile: false,
                hasLink: false,
                fileType: "all",
                sort: "newest",
                limit: 20,
                docKinds,
              }),
              (result) =>
                result.hits.flatMap((hit) => (hit.kind === "doc" ? [hit.docId] : [])).toSorted(),
            );
          assert.deepStrictEqual(yield* search(["doc"]), [prose.id]);
          assert.deepStrictEqual(yield* search(), [prose.id]);
          assert.deepStrictEqual(yield* search(all), [prose.id, deck.id, book.id].toSorted());

          // Moving the deck from A to B: Bea (A only) loses it, Cal takes B's view.
          yield* moveDocToSpace(yield* docOf(owner, deck.id), inB);
          const read = yield* readDocRolesOnDocs(
            ada,
            [owner, bea, cal, owner],
            [deck.id, prose.id],
          );
          assert.isAbove(read.readAtMicros, 0);
          assert.deepStrictEqual(read.roles, [
            {
              docId: deck.id,
              roles: [
                { userId: owner, role: "edit" },
                { userId: bea, role: null },
                { userId: cal, role: "view" },
              ],
              spaceId: spaceB.id,
            },
            {
              docId: prose.id,
              roles: [
                { userId: owner, role: "edit" },
                { userId: bea, role: "edit" },
                { userId: cal, role: "edit" },
              ],
              spaceId: spaceA.id,
            },
          ]);
          // Nobody asked about: each doc's Space is still read, from the same statement.
          const spacesOnly = yield* readDocRolesOnDocs(ada, [], [deck.id]);
          assert.isAbove(spacesOnly.readAtMicros, read.readAtMicros);
          assert.deepStrictEqual(spacesOnly.roles, [
            { docId: deck.id, roles: [], spaceId: spaceB.id },
          ]);
          assert.deepStrictEqual(yield* readDocRolesOnDocs(ada, [bea], ["not-a-uuid"]), {
            readAtMicros: 0,
            roles: [],
          });
        }),
      ),
    timeout,
  );
});

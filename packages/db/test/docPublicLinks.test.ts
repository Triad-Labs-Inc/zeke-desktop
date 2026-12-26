import { assert, describe, it } from "@effect/vitest";
import { isValidDocPublicLinkToken } from "@zeke/shared/docRules";
import { Effect, Exit } from "effect";
import {
  createDoc,
  createWorkspace,
  countInboxUnread,
  deleteDoc,
  DocRoleNotAllowed,
  findDocAccess,
  findWorkspaceMember,
  getDoc,
  type InboxAskedKinds,
  type InboxDocPublicLinkDetails,
  type InboxItemDetails,
  InboxItemNotFound,
  listDocs,
  listWorkspaceInbox,
  listWorkspacePublicDocLinks,
  listWorkspacesOf,
  makeDocPrivate,
  NoDocAccess,
  PublicDocLinkNotFound,
  PublicDocLinksDisabled,
  revokeWorkspacePublicDocLink,
  setWorkspacePublicDocLinks,
  markAllInboxRead,
  markDocPublicLinkInboxItemRead,
  projectDocBlocks,
  readPublicDocBlocksByToken,
  readPublicDocByToken,
  setDocPublicLink,
  shareDoc,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { newDocPublicLinkToken } from "../src/docPublicLinks.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * Doc public links against the real local Postgres: who may turn one on
 * and off, a new token each time, what reading by token answers, and the
 * owner's Inbox item when someone else turns one on.
 */

const user = (userId: string) => ({ kind: "user", userId }) as const;

/** What a build that shows every doc item asks for. */
const allDocKinds: InboxAskedKinds = {
  includeDocs: true,
  includePublicDocLinks: true,
  includeSavedReminders: false,
  docKinds: ["doc"],
};

const makeTeam = (name = "Fernhill") =>
  Effect.gen(function* () {
    const founder = yield* insertUser(`${name} founder`);
    const workspace = yield* createWorkspace({ name, userId: founder });
    const add = (userName: string, role: "admin" | "member" | "guest" = "member") =>
      Effect.gen(function* () {
        const userId = yield* insertUser(userName);
        yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
        return userId;
      });
    const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
    const docOf = (userId: string, docId: string) =>
      Effect.flatMap(memberOf(userId), (member) => findDocAccess(member, docId));
    const inbox = (
      userId: string,
      kinds: InboxAskedKinds = allDocKinds,
      filter: "all" | "mentions" = "all",
    ) =>
      Effect.flatMap(memberOf(userId), (member) =>
        listWorkspaceInbox(member, { filter, unreadsOnly: false, ...kinds, limit: 100 }),
      );
    const linkItems = (
      userId: string,
      kinds: InboxAskedKinds = allDocKinds,
      filter: "all" | "mentions" = "all",
    ) =>
      Effect.map(inbox(userId, kinds, filter), (page) => ({
        items: page.items.filter(
          (item: InboxItemDetails): item is InboxDocPublicLinkDetails =>
            item.kind === "doc_public_link",
        ),
        unreadCount: page.unreadCount,
      }));
    const unread = (userId: string, kinds: InboxAskedKinds = allDocKinds) =>
      Effect.flatMap(memberOf(userId), (member) => countInboxUnread(member, kinds));
    return { workspace, founder, add, memberOf, docOf, inbox, linkItems, unread };
  });

/** Maya's doc, shared with an editor (Eli), a commenter (Cora) and a viewer (Vic). */
const sharedDoc = Effect.gen(function* () {
  const team = yield* makeTeam();
  const maya = yield* team.add("Maya");
  const eli = yield* team.add("Eli");
  const cora = yield* team.add("Cora");
  const vic = yield* team.add("Vic");
  const created = yield* createDoc(yield* team.memberOf(maya), { title: "Launch <plan>" });
  const owned = yield* team.docOf(maya, created.id);
  yield* shareDoc(owned, { target: user(eli), role: "edit" });
  yield* shareDoc(owned, { target: user(cora), role: "comment" });
  yield* shareDoc(owned, { target: user(vic), role: "view" });
  const accessOf = (userId: string) => team.docOf(userId, created.id);
  return { team, maya, eli, cora, vic, docId: created.id, accessOf };
});

const tokenOf = (details: { readonly publicLink: { readonly token: string } | null }) => {
  if (details.publicLink === null) {
    throw new Error("The doc has no public link.");
  }
  return details.publicLink.token;
};

describe("doc public links", () => {
  it("makes 22-character base64url tokens, each new", () => {
    const tokens = new Set(Array.from({ length: 200 }, newDocPublicLinkToken));
    assert.strictEqual(tokens.size, 200);
    for (const token of tokens) {
      assert.isTrue(isValidDocPublicLinkToken(token), token);
    }
  });

  it.live(
    "is turned on and off by the owner and editors, never commenters or viewers",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, cora, vic, accessOf, docId } = yield* sharedDoc;
          for (const refused of [cora, vic]) {
            const failed = yield* setDocPublicLink(yield* accessOf(refused), true).pipe(
              Effect.flip,
            );
            assert.instanceOf(failed, DocRoleNotAllowed);
          }

          const on = yield* setDocPublicLink(yield* accessOf(maya), true);
          assert.isTrue(on.changed);
          assert.isFalse(on.notifyOwner);
          assert.strictEqual(on.ownerId, maya);
          assert.deepStrictEqual(on.affectedUserIds, [maya, eli, cora, vic].toSorted());
          assert.isTrue(on.doc.hasPublicLink);
          assert.strictEqual(on.doc.publicLink?.enabledByUserId, maya);
          assert.strictEqual(on.doc.publicLink?.enabledByName, "Maya");
          const token = tokenOf(on.doc);
          assert.isTrue(isValidDocPublicLinkToken(token));

          // Turning it on again keeps the same address.
          const again = yield* setDocPublicLink(yield* accessOf(eli), true);
          assert.isFalse(again.changed);
          assert.isFalse(again.notifyOwner);
          assert.strictEqual(tokenOf(again.doc), token);

          // Only editors read the token; everyone sees that there is one.
          for (const reader of [cora, vic]) {
            const details = yield* getDoc(yield* accessOf(reader));
            assert.isTrue(details.hasPublicLink);
            assert.isNull(details.publicLink);
          }
          assert.strictEqual(tokenOf(yield* getDoc(yield* accessOf(eli))), token);
          const listed = yield* listDocs(yield* team.memberOf(vic));
          assert.isTrue(listed.docs.find((doc) => doc.id === docId)?.hasPublicLink);

          const off = yield* setDocPublicLink(yield* accessOf(eli), false);
          assert.isTrue(off.changed);
          assert.isFalse(off.notifyOwner);
          assert.isFalse(off.doc.hasPublicLink);
          assert.isNull(off.doc.publicLink);
          assert.isNull(yield* readPublicDocByToken(token));
          const offAgain = yield* setDocPublicLink(yield* accessOf(maya), false);
          assert.isFalse(offAgain.changed);
        }),
      ),
    timeout,
  );

  it.live(
    "gives a new token every time it is turned on, and never revives an old one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { maya, accessOf } = yield* sharedDoc;
          const first = tokenOf((yield* setDocPublicLink(yield* accessOf(maya), true)).doc);
          yield* setDocPublicLink(yield* accessOf(maya), false);
          const second = tokenOf((yield* setDocPublicLink(yield* accessOf(maya), true)).doc);
          assert.notStrictEqual(first, second);
          assert.isNull(yield* readPublicDocByToken(first));
          assert.isNotNull(yield* readPublicDocByToken(second));
        }),
      ),
    timeout,
  );

  it.live(
    "reads only what the public page shows, by token alone",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, accessOf, docId } = yield* sharedDoc;
          const token = tokenOf((yield* setDocPublicLink(yield* accessOf(maya), true)).doc);
          const read = yield* readPublicDocByToken(token);
          assert.isNotNull(read);
          assert.deepStrictEqual(Object.keys(read ?? {}).toSorted(), [
            "docId",
            "editedAt",
            "formatVersion",
            "title",
            "updatedAt",
          ]);
          assert.strictEqual(read?.docId, docId);
          assert.strictEqual(read?.title, "Launch <plan>");
          assert.strictEqual(read?.formatVersion, 1);
          assert.deepStrictEqual(yield* readPublicDocBlocksByToken(token), []);
          yield* projectDocBlocks({
            kind: "doc",
            workspaceId: team.workspace.id,
            docId,
            formatVersion: 1,
            blocks: [
              { blockId: "b-1", kind: "heading1", text: "First" },
              { blockId: "b-2", kind: "paragraph", text: "Second" },
            ],
            editedAt: new Date(),
          });
          assert.deepStrictEqual(yield* readPublicDocBlocksByToken(token), [
            { kind: "heading1", text: "First" },
            { kind: "paragraph", text: "Second" },
          ]);

          // Tokens of another form, or of no link, read nothing.
          for (const other of ["", "x", `${token}x`, token.toLowerCase().replace(/./, "!")]) {
            assert.isNull(yield* readPublicDocByToken(other));
          }
          assert.isNull(yield* readPublicDocByToken(newDocPublicLinkToken()));
          assert.deepStrictEqual(yield* readPublicDocBlocksByToken(newDocPublicLinkToken()), []);
        }),
      ),
    timeout,
  );

  it.live(
    "is gone when the doc is made Private or deleted",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, accessOf, docId } = yield* sharedDoc;
          const token = tokenOf((yield* setDocPublicLink(yield* accessOf(eli), true)).doc);
          const madePrivate = yield* makeDocPrivate(yield* accessOf(maya));
          assert.isTrue(madePrivate.ownerInboxChanged);
          assert.isFalse(madePrivate.doc.hasPublicLink);
          assert.isNull(yield* readPublicDocByToken(token));

          // An owner's own link on a Private doc: deleting clears no notice.
          const own = tokenOf((yield* setDocPublicLink(yield* accessOf(maya), true)).doc);
          const deleted = yield* deleteDoc(yield* team.memberOf(maya), docId);
          assert.isFalse(deleted.ownerInboxChanged);
          assert.isNull(yield* readPublicDocByToken(own));
        }),
      ),
    timeout,
  );

  it.live(
    "tells a deleted doc's owner their Inbox changed when an editor had turned it on",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, accessOf, docId } = yield* sharedDoc;
          yield* setDocPublicLink(yield* accessOf(eli), true);
          const deleted = yield* deleteDoc(yield* team.memberOf(maya), docId);
          assert.isTrue(deleted.ownerInboxChanged);
          assert.deepStrictEqual(yield* team.linkItems(maya), { items: [], unreadCount: 0 });
        }),
      ),
    timeout,
  );
});

describe("doc public links in the Inbox", () => {
  it.live(
    "shows the owner an unread item when an editor turns the link on, only with includePublicDocLinks and only under All",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, cora, accessOf, docId } = yield* sharedDoc;
          const on = yield* setDocPublicLink(yield* accessOf(eli), true);
          assert.isTrue(on.notifyOwner);
          assert.strictEqual(on.ownerId, maya);

          const owner = yield* team.linkItems(maya);
          assert.strictEqual(owner.unreadCount, 1);
          assert.strictEqual(owner.items.length, 1);
          const [item] = owner.items;
          assert.strictEqual(item?.itemKey, `doc_public_link:${docId}`);
          assert.strictEqual(item?.docId, docId);
          assert.strictEqual(item?.docTitle, "Launch <plan>");
          assert.isTrue(item?.isUnread);
          assert.deepStrictEqual(item?.enabledBy, { userId: eli, name: "Eli", image: null });
          assert.strictEqual(item?.activityAt.getTime(), on.doc.publicLink?.enabledAt.getTime());

          // Builds that know only doc comments, or no doc items, never see
          // it or count it; Mentions never shows it.
          for (const kinds of [
            { ...allDocKinds, includePublicDocLinks: false },
            { ...allDocKinds, includeDocs: false, includePublicDocLinks: false },
          ]) {
            const older = yield* team.inbox(maya, kinds);
            assert.deepStrictEqual(older.items, []);
            assert.strictEqual(older.unreadCount, 0);
            assert.strictEqual(yield* team.unread(maya, kinds), 0);
          }
          const linksOnly = { ...allDocKinds, includeDocs: false };
          assert.strictEqual((yield* team.linkItems(maya, linksOnly)).items.length, 1);
          assert.strictEqual(yield* team.unread(maya, linksOnly), 1);
          assert.deepStrictEqual((yield* team.linkItems(maya, allDocKinds, "mentions")).items, []);

          // Nobody else has it: not the editor who turned it on, not a commenter.
          assert.deepStrictEqual(yield* team.linkItems(eli), { items: [], unreadCount: 0 });
          assert.deepStrictEqual(yield* team.linkItems(cora), { items: [], unreadCount: 0 });
        }),
      ),
    timeout,
  );

  it.live(
    "makes no item when the owner turns the link on",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, accessOf } = yield* sharedDoc;
          const on = yield* setDocPublicLink(yield* accessOf(maya), true);
          assert.isFalse(on.notifyOwner);
          assert.deepStrictEqual(yield* team.linkItems(maya), { items: [], unreadCount: 0 });
        }),
      ),
    timeout,
  );

  it.live(
    "is marked read by the owner only, and is unread again when the link is turned on again",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, cora, accessOf } = yield* sharedDoc;
          yield* setDocPublicLink(yield* accessOf(eli), true);
          for (const refused of [eli, cora]) {
            const failed = yield* markDocPublicLinkInboxItemRead(yield* accessOf(refused)).pipe(
              Effect.flip,
            );
            assert.instanceOf(failed, InboxItemNotFound);
          }
          const marked = yield* markDocPublicLinkInboxItemRead(yield* accessOf(maya));
          assert.strictEqual(marked.docId, (yield* accessOf(maya)).docId);
          const read = yield* team.linkItems(maya);
          assert.strictEqual(read.unreadCount, 0);
          assert.isFalse(read.items[0]?.isUnread);
          // Marking twice is fine.
          yield* markDocPublicLinkInboxItemRead(yield* accessOf(maya));

          yield* setDocPublicLink(yield* accessOf(eli), false);
          assert.deepStrictEqual(yield* team.linkItems(maya), { items: [], unreadCount: 0 });
          // With no link, there is nothing to mark.
          const none = yield* markDocPublicLinkInboxItemRead(yield* accessOf(maya)).pipe(
            Effect.flip,
          );
          assert.instanceOf(none, InboxItemNotFound);

          yield* setDocPublicLink(yield* accessOf(eli), true);
          const again = yield* team.linkItems(maya);
          assert.strictEqual(again.unreadCount, 1);
          assert.isTrue(again.items[0]?.isUnread);
        }),
      ),
    timeout,
  );

  it.live(
    "is covered by Mark all as read, and a link turned on later is unread",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, accessOf } = yield* sharedDoc;
          yield* setDocPublicLink(yield* accessOf(eli), true);
          yield* markAllInboxRead(yield* team.memberOf(maya));
          assert.strictEqual(yield* team.unread(maya), 0);
          yield* setDocPublicLink(yield* accessOf(eli), false);
          yield* setDocPublicLink(yield* accessOf(eli), true);
          assert.strictEqual(yield* team.unread(maya), 1);
        }),
      ),
    timeout,
  );

  it.live(
    "goes away when the owner moves the doc to Private",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, accessOf } = yield* sharedDoc;
          yield* setDocPublicLink(yield* accessOf(eli), true);
          assert.strictEqual(yield* team.unread(maya), 1);
          yield* makeDocPrivate(yield* accessOf(maya));
          assert.deepStrictEqual(yield* team.linkItems(maya), { items: [], unreadCount: 0 });
        }),
      ),
    timeout,
  );
});

/**
 * Maya's shared doc (as {@link sharedDoc}), with an admin (Ann), a guest
 * (Gus), and Maya's second doc, Private, that nobody else has.
 */
const adminTeam = Effect.gen(function* () {
  const shared = yield* sharedDoc;
  const { team, maya } = shared;
  const ann = yield* team.add("Ann", "admin");
  const gus = yield* team.add("Gus", "guest");
  const privateDoc = yield* createDoc(yield* team.memberOf(maya), { title: "Diary" });
  const privateAccess = () => team.docOf(maya, privateDoc.id);
  const list = (userId: string) =>
    Effect.flatMap(team.memberOf(userId), (member) => listWorkspacePublicDocLinks(member));
  const revoke = (userId: string, docId: string) =>
    Effect.flatMap(team.memberOf(userId), (member) => revokeWorkspacePublicDocLink(member, docId));
  const setSwitch = (userId: string, enabled: boolean) =>
    Effect.flatMap(team.memberOf(userId), (member) => setWorkspacePublicDocLinks(member, enabled));
  return {
    ...shared,
    ann,
    gus,
    privateDocId: privateDoc.id,
    privateAccess,
    list,
    revoke,
    setSwitch,
  };
});

describe("the workspace's public doc links", () => {
  it.live(
    "lists every linked doc by title for owners and admins only, never its text or token",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, cora, gus, ann, accessOf, docId, privateDocId, privateAccess } =
            yield* adminTeam;
          const empty = yield* listWorkspacePublicDocLinks(yield* team.memberOf(ann));
          assert.deepStrictEqual(empty, { enabled: true, links: [] });

          yield* setDocPublicLink(yield* accessOf(eli), true);
          yield* setDocPublicLink(yield* privateAccess(), true);

          for (const runner of [team.founder, ann]) {
            const listed = yield* listWorkspacePublicDocLinks(yield* team.memberOf(runner));
            assert.isTrue(listed.enabled);
            // Most recently turned on first.
            assert.deepStrictEqual(
              listed.links.map((link) => [link.docId, link.title, link.enabledByName]),
              [
                [privateDocId, "Diary", "Maya"],
                [docId, "Launch <plan>", "Eli"],
              ],
            );
            for (const link of listed.links) {
              assert.deepStrictEqual(Object.keys(link).toSorted(), [
                "docId",
                "enabledAt",
                "enabledByName",
                "enabledByUserId",
                "title",
              ]);
              assert.instanceOf(link.enabledAt, Date);
            }
            assert.deepStrictEqual(
              listed.links.map((link) => link.enabledByUserId),
              [maya, eli],
            );
          }

          for (const refused of [maya, cora, gus]) {
            const failed = yield* listWorkspacePublicDocLinks(yield* team.memberOf(refused)).pipe(
              Effect.flip,
            );
            assert.instanceOf(failed, WorkspaceRoleNotAllowed);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "lets an admin turn off a link on a doc they cannot read, and answers one way for every doc without one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, ann, accessOf, docId, privateDocId, privateAccess, revoke } =
            yield* adminTeam;
          const sharedToken = tokenOf((yield* setDocPublicLink(yield* accessOf(eli), true)).doc);
          const privateToken = tokenOf((yield* setDocPublicLink(yield* privateAccess(), true)).doc);
          // Ann has neither doc.
          for (const id of [docId, privateDocId]) {
            assert.instanceOf(yield* Effect.flip(team.docOf(ann, id)), NoDocAccess);
          }
          assert.strictEqual(yield* team.unread(maya), 1);

          const sharedGone = yield* revoke(ann, docId);
          assert.strictEqual(sharedGone.ownerId, maya);
          assert.isTrue(sharedGone.ownerInboxChanged);
          assert.include(sharedGone.affectedUserIds, eli);
          assert.deepStrictEqual(
            sharedGone.read.links.map((link) => link.docId),
            [privateDocId],
          );
          assert.isNull(yield* readPublicDocByToken(sharedToken));
          assert.deepStrictEqual(yield* team.linkItems(maya), { items: [], unreadCount: 0 });

          const privateGone = yield* revoke(team.founder, privateDocId);
          assert.isFalse(privateGone.ownerInboxChanged);
          assert.deepStrictEqual(privateGone.affectedUserIds, [maya]);
          assert.deepStrictEqual(privateGone.read, { enabled: true, links: [] });
          assert.isNull(yield* readPublicDocByToken(privateToken));
          assert.isFalse((yield* getDoc(yield* privateAccess())).hasPublicLink);

          // A Private doc with no link, a shared one with no link, no doc,
          // and no uuid all answer alike.
          for (const id of [privateDocId, docId, crypto.randomUUID(), "not-a-doc"]) {
            const failed = yield* revoke(ann, id).pipe(Effect.flip);
            assert.instanceOf(failed, PublicDocLinkNotFound);
          }
          // Members, even the doc's owner, turn their own link off on the doc.
          yield* setDocPublicLink(yield* accessOf(maya), true);
          for (const refused of [maya, eli]) {
            assert.instanceOf(yield* Effect.flip(revoke(refused, docId)), WorkspaceRoleNotAllowed);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "turned off, deletes every link at once, refuses new ones, and never brings old addresses back",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, maya, eli, cora, vic, ann, accessOf, docId, privateAccess, setSwitch } =
            yield* adminTeam;
          const sharedToken = tokenOf((yield* setDocPublicLink(yield* accessOf(eli), true)).doc);
          const privateToken = tokenOf((yield* setDocPublicLink(yield* privateAccess(), true)).doc);
          yield* projectDocBlocks({
            kind: "doc",
            workspaceId: team.workspace.id,
            docId,
            formatVersion: 1,
            blocks: [{ blockId: "b-1", kind: "paragraph", text: "Hello" }],
            editedAt: new Date(),
          });
          assert.lengthOf(yield* readPublicDocBlocksByToken(sharedToken), 1);
          assert.strictEqual(yield* team.unread(maya), 1);

          for (const refused of [maya, eli]) {
            assert.instanceOf(
              yield* Effect.flip(setSwitch(refused, false)),
              WorkspaceRoleNotAllowed,
            );
          }

          const off = yield* setSwitch(ann, false);
          assert.isTrue(off.changed);
          assert.strictEqual(off.revokedCount, 2);
          assert.deepStrictEqual(off.read, { enabled: false, links: [] });
          assert.deepStrictEqual(off.affectedDocAudienceUserIds, [maya, eli, cora, vic].toSorted());
          assert.deepStrictEqual(off.affectedOwnerInboxUserIds, [maya]);
          for (const token of [sharedToken, privateToken]) {
            assert.isNull(yield* readPublicDocByToken(token));
            assert.deepStrictEqual(yield* readPublicDocBlocksByToken(token), []);
          }
          assert.deepStrictEqual(yield* team.linkItems(maya), { items: [], unreadCount: 0 });
          const workspaces = yield* listWorkspacesOf(maya);
          assert.isFalse(workspaces[0]?.publicDocLinksEnabled);

          for (const editor of [maya, eli]) {
            const refused = yield* setDocPublicLink(yield* accessOf(editor), true).pipe(
              Effect.flip,
            );
            assert.instanceOf(refused, PublicDocLinksDisabled);
          }
          // Commenters are still told their role does not allow it.
          assert.instanceOf(
            yield* Effect.flip(setDocPublicLink(yield* accessOf(cora), true)),
            DocRoleNotAllowed,
          );
          // Turning a link off still answers, with nothing to turn off.
          assert.isFalse((yield* setDocPublicLink(yield* accessOf(maya), false)).changed);

          const again = yield* setSwitch(ann, false);
          assert.isFalse(again.changed);
          assert.strictEqual(again.revokedCount, 0);
          assert.deepStrictEqual(again.affectedDocAudienceUserIds, []);

          const on = yield* setSwitch(team.founder, true);
          assert.isTrue(on.changed);
          assert.deepStrictEqual(on.read, { enabled: true, links: [] });
          assert.isTrue((yield* listWorkspacesOf(maya))[0]?.publicDocLinksEnabled);
          for (const token of [sharedToken, privateToken]) {
            assert.isNull(yield* readPublicDocByToken(token));
          }
          const fresh = tokenOf((yield* setDocPublicLink(yield* accessOf(eli), true)).doc);
          assert.notStrictEqual(fresh, sharedToken);
          assert.strictEqual((yield* readPublicDocByToken(fresh))?.docId, docId);
        }),
      ),
    timeout,
  );

  it.live(
    "never turns a link on after the switch went off, and never deadlocks with it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ann, eli, accessOf, setSwitch } = yield* adminTeam;
          for (let round = 0; round < 6; round++) {
            yield* setSwitch(ann, true);
            const access = yield* accessOf(eli);
            const turnOn = Effect.exit(setDocPublicLink(access, true));
            const turnOff = Effect.exit(setSwitch(ann, false));
            const [onExit, offExit] =
              round % 2 === 0
                ? yield* Effect.all([turnOn, turnOff], { concurrency: "unbounded" })
                : yield* Effect.all([turnOff, turnOn], { concurrency: "unbounded" }).pipe(
                    Effect.map(([off, on]) => [on, off] as const),
                  );
            // Neither was aborted as a deadlock.
            assert.isTrue(Exit.isSuccess(offExit), `round ${round}`);
            if (Exit.isFailure(onExit)) {
              const failed = yield* Effect.flip(onExit);
              assert.instanceOf(failed, PublicDocLinksDisabled, `round ${round}`);
            }
            // Whichever came first, the switch is off and no link is left.
            const listed = yield* setSwitch(ann, false);
            assert.deepStrictEqual(listed.read, { enabled: false, links: [] }, `round ${round}`);
            assert.strictEqual(listed.revokedCount, 0, `round ${round}`);
          }
        }),
      ),
    timeout,
  );
});

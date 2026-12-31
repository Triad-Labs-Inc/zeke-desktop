import { assert, describe, it } from "@effect/vitest";
import {
  createDoc,
  createDocComment,
  createDocInSpace,
  createSpace,
  createSpaceFolder,
  deleteDoc,
  deleteSpace,
  findDocAccess,
  findSpaceAccess,
  findWorkspaceMember,
  getDoc,
  leaveSpace,
  makeDocPrivate,
  moveDocToSpace,
  projectDocBlocks,
  removeSpaceMember,
  Database,
  findAgentWorkspace,
  setDocCommentResolved,
  setDocPublicLink,
  setSpaceMember,
  shareDoc,
} from "@zeke/db";
import { emptyStudioBoardBody, studioBoardToYDoc } from "@zeke/doc-format/whiteboardFile";
import { applyWorkbookPatchOpsToYDoc, workbookToYjsUpdate } from "@zeke/doc-format/workbook";
import { localServerOrigin } from "@zeke/shared";
import { workspaceTextNotice } from "@zeke/shared/agentWorkspaceReading";
import { docLinkOf } from "@zeke/shared/docPermalinks";
import { type DocKind, docKinds, publicDocPath } from "@zeke/shared/docRules";
import { Effect } from "effect";
import * as Y from "yjs";
import { listOf } from "./testAgentCalls.ts";
import {
  boardOf,
  deckOf,
  type Harbor,
  makeHarbor,
  paragraph,
  proseOf,
  saying,
  workbookOf,
} from "./testAgentHarbor.ts";
import { makeAgentReads } from "../src/connectedAgents/agentReads.ts";
import { timeout } from "./testConnectedAgents.ts";

/**
 * What a connected agent gets of its person's Spaces, over the Worker's own handler. That each
 * tool is closed with its workspace is in `connectedAgentsTools.test.ts`.
 */

const reader = {
  doc: { tool: "read_doc", noun: "doc" },
  slides: { tool: "read_slides", noun: "deck" },
  sheets: { tool: "read_sheets", noun: "workbook" },
  whiteboard: { tool: "read_whiteboard", noun: "whiteboard" },
} as const;

const read = (t: Harbor, kind: DocKind, reference: string, more: object = {}) =>
  t.call(reader[kind].tool, { [reader[kind].noun]: reference, ...more });

const refusalOf = (t: Harbor, kind: DocKind, reference: string, more: object = {}) =>
  Effect.map(read(t, kind, reference, more), ({ refused, text }) => {
    assert.isTrue(refused, `${kind} ${reference}: ${text}`);
    assert.notInclude(text, "secret");
    return text;
  });

const dataOf = (t: Harbor, kind: DocKind, reference: string, more: object = {}) =>
  Effect.map(read(t, kind, reference, more), ({ refused, text, data }) => {
    assert.isFalse(refused, text);
    return data;
  });

const linkOf = (workspaceId: string, docId: string) =>
  docLinkOf(localServerOrigin, { workspaceId, docId }) ?? assert.fail("Both are IDs.");

const titlesIn = (t: Harbor, input: object = {}) =>
  Effect.map(t.call("list_space_items", input), ({ data, text }) => {
    assert.notInclude(text, "secret");
    return listOf(data["items"]).map(({ title }) => title);
  });
/** What stands beside Personal, which is always the first. */
const spacesOf = (t: Harbor) =>
  Effect.map(t.call("list_spaces", {}), ({ data }) => {
    const [personal, ...spaces] = listOf(data["spaces"]);
    assert.strictEqual(personal?.["id"], "personal");
    return spaces;
  });

const launchTitles = ["Ideas", "Costs", "Pitch", "Notes"];

describe("a document", () => {
  it.live(
    "is closed unless it is in a Space the person is in now or their own, always with the same words",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const { harbor, launch, plans, elsewhere, docs } = t.ids;
        const bob = yield* t.memberOf(t.bobId);
        const ada = yield* t.memberOf(t.adaId);
        const adaInFernhill = yield* t.db(
          findWorkspaceMember({ workspaceId: t.fernhill, userId: t.adaId }),
        );
        const vault = yield* t.makeSpace("Vault", []);
        const doomed = yield* t.makeSpace("Doomed", [t.adaId]);
        const far = yield* t.makeSpace("Far", [], { workspaceId: elsewhere });
        const own = yield* t.db(createSpace(adaInFernhill, { name: "Own" }));
        const ownSpace = yield* t.db(findSpaceAccess(adaInFernhill, own.space.id));
        const accessOf = (member: typeof bob, docId: string) =>
          t.db(findDocAccess(member, docId, { kinds: docKinds }));
        const outside = (member: typeof bob, kind: DocKind) =>
          Effect.map(t.db(createDoc(member, { title: "Private", kind })), (doc) => {
            t.fillRoom(doc, saying(kind, "secret of one person"));
            return doc.id;
          });

        const closed: Array<readonly [DocKind, string]> = [];
        for (const kind of docKinds) {
          const add = (spaceId: string) => t.addDoc(spaceId, kind, "Closed");
          const shared: Array<string> = [];
          for (const target of [
            { kind: "user", userId: t.adaId },
            { kind: "channel", channelId: plans },
          ] as const) {
            // Of the other kinds, one outside a Space is its owner's alone.
            if (kind !== "doc") break;
            const docId = yield* outside(bob, kind);
            yield* t.db(shareDoc(yield* accessOf(bob, docId), { target, role: "edit" }));
            // She can open it herself.
            yield* accessOf(ada, docId);
            shared.push(docId);
          }
          const inFernhill = yield* t.db(
            createDocInSpace(ownSpace, { title: "Closed in Fernhill", kind }),
          );
          t.fillRoom(inFernhill.doc, saying(kind, "secret in Fernhill"), {
            workspaceId: t.fernhill,
          });
          const deleted = yield* add(launch);
          yield* t.db(deleteDoc(bob, deleted, { kinds: docKinds }));
          const madePrivate = yield* add(launch);
          yield* t.db(makeDocPrivate(yield* accessOf(bob, madePrivate)));
          const movedOut = yield* add(launch);
          yield* t.db(
            moveDocToSpace(yield* accessOf(bob, movedOut), yield* t.spaceOf(t.bobId, vault)),
          );
          const gone = yield* add(doomed);
          for (const docId of [
            yield* outside(bob, kind),
            ...shared,
            yield* add(vault),
            yield* add(far),
            inFernhill.doc.id,
            deleted,
            madePrivate,
            movedOut,
            gone,
          ]) {
            closed.push([kind, docId], [kind, linkOf(harbor, docId)]);
          }
          // One she may read, by a link that says it is of another workspace, or of another server.
          closed.push([kind, linkOf(t.fernhill, docs[kind])]);
          for (const origin of ["https://zeke.example", `${localServerOrigin}.zeke.example`]) {
            closed.push([
              kind,
              docLinkOf(origin, { workspaceId: harbor, docId: docs[kind] }) ?? assert.fail(),
            ]);
          }
        }
        const open = yield* outside(bob, "doc");
        const { doc } = yield* t.db(setDocPublicLink(yield* accessOf(bob, open), true));
        const token = doc.publicLink?.token ?? assert.fail("It has a public link.");
        for (const reference of [
          open,
          token,
          publicDocPath(token),
          `${localServerOrigin}${publicDocPath(token)}`,
        ]) {
          closed.push(["doc", reference]);
        }
        yield* t.db(deleteSpace(yield* t.spaceOf(t.bobId, doomed)));

        t.rooms.snapshotReads.length = 0;
        for (const kind of docKinds) {
          const noSuch = yield* refusalOf(t, kind, crypto.randomUUID());
          assert.include(noSuch, `There is no ${reader[kind].noun} with that ID or link`);
          assert.strictEqual(yield* refusalOf(t, kind, "\u0001 not an id"), noSuch);
          for (const [, reference] of closed) {
            // Not told either that it would be of another kind.
            assert.strictEqual(yield* refusalOf(t, kind, reference), noSuch, reference);
          }
        }
        assert.deepStrictEqual(t.rooms.snapshotReads, [], "no room is woken for a refusal");
        assert.deepStrictEqual(yield* titlesIn(t), launchTitles);

        // Out of the Space while the agent works.
        assert.isFalse((yield* read(t, "doc", docs.doc)).refused);
        yield* t.db(removeSpaceMember(yield* t.spaceOf(t.bobId, launch), { userId: t.adaId }));
        t.rooms.snapshotReads.length = 0;
        for (const kind of docKinds) {
          const noSuch = yield* refusalOf(t, kind, crypto.randomUUID());
          assert.strictEqual(yield* refusalOf(t, kind, docs[kind]), noSuch);
        }
        assert.deepStrictEqual(t.rooms.snapshotReads, []);
        assert.deepStrictEqual(yield* titlesIn(t), []);
        yield* t.cleanUp;
      }),
    60_000,
  );

  it.live(
    "is read by its ID or its link, as it is now, and the tool for its kind is named",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const { harbor, launch, docs } = t.ids;
        const editedAt = Date.parse("2026-12-30T10:00:00.000Z");
        for (const kind of docKinds) {
          const { noun, tool } = reader[kind];
          // Postgres still has what someone deleted since.
          yield* t.db(
            projectDocBlocks({
              workspaceId: harbor,
              docId: docs[kind],
              formatVersion: 1,
              kind,
              blocks: [{ blockId: "old", kind: "paragraph", text: "secret since deleted" }],
              editedAt: new Date(editedAt - 60_000),
            }),
          );
          t.fillRoom({ id: docs[kind], kind }, saying(kind, "What it says now"), {
            updatedAt: editedAt,
          });
          const link = linkOf(harbor, docs[kind]);
          for (const reference of [docs[kind], ` ${docs[kind].toUpperCase()} `, link]) {
            const { text, data, refused } = yield* read(t, kind, reference);
            assert.isFalse(refused, text);
            assert.include(text, "What it says now", kind);
            assert.include(text, workspaceTextNotice);
            for (const never of ["secret", "zeke-desktop:", "@test.invalid", "/api/", t.bobId]) {
              assert.notInclude(text, never, kind);
            }
            assert.deepStrictEqual(data[noun], {
              id: docs[kind],
              title: { doc: "Notes", slides: "Pitch", sheets: "Costs", whiteboard: "Ideas" }[kind],
              kind,
              spaceId: launch,
              spaceName: "Launch",
              folderId: null,
              folderName: null,
              role: "edit",
              updatedAt: new Date(editedAt).toISOString(),
              url: link,
            });
          }
          t.rooms.snapshotReads.length = 0;
          for (const other of docKinds.filter((each) => each !== kind)) {
            assert.strictEqual(
              yield* refusalOf(t, other, docs[kind]),
              `That is a ${noun}, not a ${reader[other].noun}: ${tool} reads it.`,
            );
          }
          assert.deepStrictEqual(t.rooms.snapshotReads, []);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "is never read from an old copy, and one that can't be read is a plain refusal",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const { harbor, launch, docs } = t.ids;
        for (const kind of docKinds) {
          const { noun } = reader[kind];
          const doc = { id: docs[kind], kind };
          t.rooms.snapshots.set(doc.id, "unreachable");
          assert.strictEqual(
            yield* refusalOf(t, kind, doc.id),
            "Zeke could not answer now. Try again.",
          );

          // Nobody opened it yet.
          t.rooms.snapshots.delete(doc.id);
          const empty = yield* dataOf(t, kind, doc.id);
          assert.notInclude(JSON.stringify(empty), "secret");
          // One with no text to copy: a board with only drawings, or a doc someone cleared.
          const wordless = yield* t.addDoc(launch, kind, "Wordless");
          t.rooms.snapshots.delete(wordless);
          yield* t.db(
            projectDocBlocks({
              workspaceId: harbor,
              docId: wordless,
              formatVersion: 1,
              kind,
              blocks: [],
              snapshot: new Uint8Array([1]),
              editedAt: new Date(),
            }),
          );
          assert.include(yield* refusalOf(t, kind, wordless), "Only an old copy of that");
          yield* t.db(
            projectDocBlocks({
              workspaceId: harbor,
              docId: doc.id,
              formatVersion: 1,
              kind,
              blocks: [{ blockId: "old", kind: "paragraph", text: "secret copy" }],
              editedAt: new Date(),
            }),
          );
          const old = `Only an old copy of that ${noun} is left here`;
          assert.include(yield* refusalOf(t, kind, doc.id), old);
          // A room that holds another doc, as only a fault of ours could make it.
          for (const wrong of [
            { docId: crypto.randomUUID() },
            { workspaceId: t.fernhill },
            { kind: kind === "doc" ? ("slides" as const) : ("doc" as const) },
          ]) {
            t.fillRoom(doc, saying(kind, "secret of another"), wrong);
            assert.include(yield* refusalOf(t, kind, doc.id), old);
          }

          t.fillRoom(doc, saying(kind, "secret of tomorrow"), { formatVersion: 99 });
          assert.include(yield* refusalOf(t, kind, doc.id), "A newer version of Zeke made that");
          t.fillRoom(doc, new Uint8Array([255, 1, 2, 3]));
          assert.strictEqual(
            yield* refusalOf(t, kind, doc.id),
            `That ${noun} holds something this version of Zeke can't read.`,
          );
        }
        assert.notInclude(t.logLines.join("\n"), "secret");
        assert.lengthOf(yield* titlesIn(t, { space: launch }), 8);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "stays as it was, for the person and for everyone else",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const ada = yield* t.memberOf(t.adaId);
        const now = Effect.forEach(docKinds, (kind) =>
          Effect.flatMap(
            t.db(findDocAccess(ada, t.ids.docs[kind], { kinds: docKinds })),
            (access) => t.db(getDoc(access)),
          ),
        );
        const before = yield* now;
        yield* t.call("list_spaces", {});
        yield* titlesIn(t);
        for (const kind of docKinds) {
          yield* dataOf(t, kind, t.ids.docs[kind]);
        }
        assert.deepStrictEqual(yield* now, before);
        const { connects, checks, accessChanges, formatChanges, commentMarks, seeds } = t.rooms;
        assert.deepStrictEqual(
          [connects, checks, accessChanges, formatChanges, commentMarks, seeds].flat(),
          [],
        );
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("a Space", () => {
  it.live(
    "is listed and named only while the person is in it",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const { launch, elsewhere } = t.ids;
        const vault = yield* t.makeSpace("Vault", []);
        const doomed = yield* t.makeSpace("Doomed", [t.adaId]);
        const left = yield* t.makeSpace("Left", [t.adaId], { role: "comment" });
        const far = yield* t.makeSpace("Far", [], { workspaceId: elsewhere });
        yield* t.addDoc(vault, "doc", "Closed");
        yield* t.addDoc(left, "doc", "Agenda");
        assert.deepStrictEqual(
          (yield* spacesOf(t)).map(({ name, role, items }) => [name, role, items]),
          [
            ["Doomed", "edit", 0],
            ["Launch", "edit", 4],
            ["Left", "comment", 1],
          ],
        );
        assert.deepStrictEqual(yield* titlesIn(t), ["Agenda", ...launchTitles]);
        assert.deepStrictEqual(yield* titlesIn(t, { space: left }), ["Agenda"]);
        assert.deepStrictEqual(yield* titlesIn(t, { space: doomed }), []);

        yield* t.db(leaveSpace(yield* t.spaceOf(t.adaId, left)));
        yield* t.db(deleteSpace(yield* t.spaceOf(t.bobId, doomed)));
        const refusal = (space: string) =>
          Effect.map(t.call("list_space_items", { space }), ({ refused, text }) => {
            assert.isTrue(refused, space);
            return text;
          });
        const noSuch = yield* refusal(crypto.randomUUID());
        assert.include(noSuch, "The person is in no Space with that ID.");
        for (const closed of [vault, doomed, left, far, "Launch", "nonsense"]) {
          assert.strictEqual(yield* refusal(closed), noSuch, closed);
        }
        assert.deepStrictEqual(
          (yield* spacesOf(t)).map(({ id }) => id),
          [launch],
        );
        assert.deepStrictEqual(yield* titlesIn(t), launchTitles);
        assert.deepStrictEqual(t.rooms.snapshotReads, [], "a list wakes no room");
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "opens to a guest's agent only what the guest was let into",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor("guest");
        const vault = yield* t.makeSpace("Vault", []);
        const closed = yield* t.addDoc(vault, "doc", "Closed");
        assert.deepStrictEqual(
          (yield* spacesOf(t)).map(({ name }) => name),
          ["Launch"],
        );
        assert.deepStrictEqual(yield* titlesIn(t), launchTitles);
        const noSuch = yield* refusalOf(t, "doc", crypto.randomUUID());
        assert.strictEqual(yield* refusalOf(t, "doc", closed), noSuch);
        yield* dataOf(t, "doc", t.ids.docs.doc);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "gives its items page by page, each once, with their folder",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const { launch } = t.ids;
        const bobs = yield* t.spaceOf(t.bobId, launch);
        const { folder } = yield* t.db(createSpaceFolder(bobs, { name: "Later" }));
        yield* t.addDoc(launch, "doc", "Someday", { folderId: folder.id });
        const vault = yield* t.makeSpace("Vault", []);
        const closed = yield* t.addDoc(vault, "doc", "Closed");
        const page = (input: object) =>
          Effect.map(t.call("list_space_items", { limit: 2, ...input }), ({ data }) => ({
            items: listOf(data["items"]),
            next: data["next"],
          }));
        const first = yield* page({});
        assert.deepStrictEqual(
          first.items.map(({ title, folderName }) => [title, folderName]),
          [
            ["Someday", "Later"],
            ["Ideas", null],
          ],
        );
        const second = yield* page({ cursor: first.next });
        const last = yield* page({ cursor: second.next });
        assert.deepStrictEqual(
          [...second.items, ...last.items].map(({ title }) => title),
          ["Costs", "Pitch", "Notes"],
        );
        assert.isUndefined(last.next);
        // Exactly full, and nothing after it.
        assert.isUndefined((yield* page({ limit: 5 })).next);

        for (const cursor of ["nonsense", closed, `9999999999999999_${closed}`, "\u0001"]) {
          const { refused, text } = yield* t.call("list_space_items", { cursor });
          assert.isTrue(refused, cursor);
          assert.notInclude(text, "Closed");
        }
        // A cursor is only a place in what the agent may read.
        assert.deepStrictEqual(yield* titlesIn(t, { cursor: `9999999999999_${closed}` }), [
          "Someday",
          ...launchTitles,
        ]);
        assert.deepStrictEqual(yield* titlesIn(t, { cursor: `0_${closed}` }), []);

        yield* t.makeSpace("Marketing", [t.adaId]);
        const { data } = yield* t.call("list_spaces", { limit: 2 });
        assert.deepStrictEqual(
          listOf(data["spaces"]).map(({ name, folders }) => [name, folders]),
          [
            ["Personal", []],
            ["Launch", [{ id: folder.id, name: "Later" }]],
          ],
        );
        const rest = yield* t.call("list_spaces", { cursor: data["next"] });
        assert.deepStrictEqual(
          listOf(rest.data["spaces"]).map(({ name }) => name),
          ["Marketing"],
        );
        assert.isTrue((yield* t.call("list_spaces", { cursor: vault })).refused);
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("Personal", () => {
  it.live(
    "is what the person owns in no Space, also a guest, shared or not, and nothing of others",
    () =>
      Effect.gen(function* () {
        for (const role of ["member", "guest"] as const) {
          const t = yield* makeHarbor(role);
          const ada = yield* t.memberOf(t.adaId);
          const bob = yield* t.memberOf(t.bobId);
          const own = yield* Effect.forEach(docKinds, (kind) =>
            Effect.map(t.db(createDoc(ada, { title: `Her ${kind}`, kind })), (doc) => {
              t.fillRoom(doc, saying(kind, "Hers alone"));
              return doc;
            }),
          );
          const target = { kind: "user", userId: t.bobId } as const;
          const herDoc = own[docKinds.indexOf("doc")] ?? assert.fail();
          yield* t.db(
            shareDoc(yield* t.db(findDocAccess(ada, herDoc.id)), { target, role: "view" }),
          );
          const bobs = yield* t.db(createDoc(bob, { title: "Bob's" }));
          yield* t.db(
            shareDoc(yield* t.db(findDocAccess(bob, bobs.id)), {
              target: { kind: "user", userId: t.adaId },
              role: "edit",
            }),
          );
          const inFernhill = yield* t.db(
            findWorkspaceMember({ workspaceId: t.fernhill, userId: t.adaId }),
          );
          yield* t.db(createDoc(inFernhill, { title: "In Fernhill" }));

          const { data } = yield* t.call("list_spaces", {});
          const [personal] = listOf(data["spaces"]);
          assert.deepInclude(personal, { name: "Personal", role: "edit", items: docKinds.length });
          const listed = yield* t.call("list_space_items", { space: "personal" });
          const items = listOf(listed.data["items"]);
          assert.sameMembers(
            items.map(({ title }) => title),
            docKinds.map((kind) => `Her ${kind}`),
          );
          for (const item of items) {
            assert.deepInclude(item, {
              spaceId: "personal",
              spaceName: "Personal",
              folderId: null,
              role: "edit",
            });
          }
          const both = yield* titlesIn(t);
          assert.lengthOf(both, docKinds.length + launchTitles.length);
          assert.lengthOf(yield* titlesIn(t, { space: t.ids.launch }), launchTitles.length);
          for (const { id, kind } of own) {
            assert.include((yield* read(t, kind, id)).text, "Hers alone");
          }
          yield* t.cleanUp;
        }
      }),
    timeout,
  );

  it.live(
    "goes with the person: one that moves to a Space they leave is closed",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const ada = yield* t.memberOf(t.adaId);
        const { id } = yield* t.db(createDoc(ada, { title: "Hers" }));
        t.fillRoom({ id, kind: "doc" }, saying("doc", "Hers alone"));
        const left = yield* t.makeSpace("Left", [t.adaId]);
        yield* t.db(
          moveDocToSpace(yield* t.db(findDocAccess(ada, id)), yield* t.spaceOf(t.adaId, left)),
        );
        assert.deepStrictEqual(yield* titlesIn(t, { space: "personal" }), []);
        assert.deepStrictEqual(yield* titlesIn(t, { space: left }), ["Hers"]);
        yield* t.db(leaveSpace(yield* t.spaceOf(t.adaId, left)));
        const noSuch = yield* refusalOf(t, "doc", crypto.randomUUID());
        assert.strictEqual(yield* refusalOf(t, "doc", id), noSuch);
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("what a read gives", () => {
  it.live(
    "is a page at a time for every kind, however much there is",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const { docs } = t.ids;
        const many = Array.from({ length: 1_500 }, (_, at) => `Line ${at} ${"word ".repeat(12)}`);
        const large = {
          doc: proseOf(...many.map((text) => paragraph(text))),
          slides: deckOf(...many.slice(0, 60).map((text) => text.repeat(20))),
          sheets: workbookOf({
            Costs: Object.fromEntries(many.map((text, at) => [`A${at + 1}`, text])),
          }),
          whiteboard: boardOf(...many),
        };
        for (const kind of docKinds) {
          t.fillRoom({ id: docs[kind], kind }, large[kind]);
          const first = yield* read(t, kind, docs[kind]);
          const { page, pages } = first.data;
          assert.strictEqual(page, 1, first.text.slice(0, 200));
          assert.isAbove(Number(pages), 1, kind);
          assert.include(first.text, "Line 0 ");
          const last = yield* read(t, kind, docs[kind], { page: pages });
          assert.include(last.text, kind === "slides" ? "Line 59 " : "Line 1499 ", kind);
          assert.notInclude(last.text, "Line 0 ");
          for (const { text } of [first, last]) {
            assert.isBelow(text.length, 80_000, kind);
          }
          assert.strictEqual(
            yield* refusalOf(t, kind, docs[kind], { page: Number(pages) + 1 }),
            `There is no page ${Number(pages) + 1}: the last one is ${String(pages)}.`,
          );
          for (const wrong of [0, -1, 1.5, "2"]) {
            assert.isTrue((yield* read(t, kind, docs[kind], { page: wrong })).refused);
          }
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "is one part when asked, and says which parts are not there",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const { docs } = t.ids;
        t.fillRoom({ id: docs.doc, kind: "doc" }, proseOf(paragraph("One"), paragraph("Two")));
        const blocks = listOf((yield* dataOf(t, "doc", docs.doc))["blocks"]);
        const two = yield* dataOf(t, "doc", docs.doc, { blocks: [blocks[1]?.["id"], "gone"] });
        assert.deepStrictEqual(
          listOf(two["blocks"]).map(({ markdown }) => markdown),
          ["Two"],
        );
        assert.deepStrictEqual(two["notInTheDoc"], ["gone"]);

        t.fillRoom({ id: docs.slides, kind: "slides" }, deckOf("One", "Two"));
        const slides = yield* dataOf(t, "slides", docs.slides, { slides: [2, "gone"] });
        const [slide, ...others] = listOf(slides["slides"]);
        assert.deepStrictEqual(others, []);
        assert.match(String(slide?.["id"]), /^slide-2~\w+$/);
        // The ID is taken back as it was given.
        const again = yield* dataOf(t, "slides", docs.slides, { slides: [slide?.["id"]] });
        assert.deepStrictEqual(again["slides"], slides["slides"]);
        assert.deepStrictEqual(slides["notInTheDeck"], ["gone"]);

        t.fillRoom({ id: docs.whiteboard, kind: "whiteboard" }, boardOf("One", "Two"));
        const board = yield* dataOf(t, "whiteboard", docs.whiteboard, {
          itemIds: ["note-2", "gone"],
        });
        assert.include(String(board["text"]), "Two");
        assert.notInclude(String(board["text"]), "One");
        assert.deepStrictEqual(board["notOnTheBoard"], ["gone"]);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "of a workbook is what was typed, sheet by sheet, and nothing of a deleted one",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const { sheets } = t.ids.docs;
        const ydoc = new Y.Doc();
        Y.applyUpdate(
          ydoc,
          workbookOf({
            Costs: { A1: "3", A2: "4", B1: "=SUM(A1:A2)" },
            Pay: { A1: "Salaries" },
            Old: { A1: "secret salary" },
          }),
        );
        applyWorkbookPatchOpsToYDoc(ydoc, [{ op: "delete_sheet", sheetId: "old" }]);
        t.fillRoom({ id: sheets, kind: "sheets" }, Y.encodeStateAsUpdate(ydoc));
        const first = yield* read(t, "sheets", sheets);
        assert.notInclude(first.text, "secret");
        assert.deepStrictEqual(
          listOf(first.data["sheets"]).map(({ name }) => name),
          ["Costs", "Pay"],
        );
        const inputsOf = (more: object) =>
          Effect.map(dataOf(t, "sheets", sheets, more), (data) =>
            listOf(data["cells"]).map(({ cell, input }) => [cell, input]),
          );
        assert.deepStrictEqual(yield* inputsOf({}), [
          ["A1", "3"],
          ["B1", "=SUM(A1:A2)"],
          ["A2", "4"],
        ]);
        assert.deepStrictEqual(yield* inputsOf({ range: "a2:A9" }), [["A2", "4"]]);
        assert.deepStrictEqual(yield* inputsOf({ sheet: "Pay" }), [["A1", "Salaries"]]);
        assert.deepStrictEqual(yield* inputsOf({ sheet: "pay", range: "B1:C3" }), []);
        for (const sheet of ["Old", "old", "nope"]) {
          assert.include(
            yield* refusalOf(t, "sheets", sheets, { sheet }),
            "There is no sheet with that ID or name",
          );
        }
        for (const range of ["nonsense", "A1:", "=A1"]) {
          assert.include(
            yield* refusalOf(t, "sheets", sheets, { range }),
            "This is no range of cells",
          );
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "says how many open comments a block has only to those whom Zeke shows them",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const { harbor, launch, docs } = t.ids;
        const bobsAccess = yield* t.db(findDocAccess(yield* t.memberOf(t.bobId), docs.doc));
        const comment = Effect.map(
          t.db(createDocComment(bobsAccess, { body: "secret remark", quote: "Agreed" })),
          (made) => made.comment.id,
        );
        const [open, resolved] = [yield* comment, yield* comment];
        yield* t.db(setDocCommentResolved(bobsAccess, resolved, true));
        const update = proseOf(paragraph("Agreed", open), paragraph("Settled", resolved));
        t.fillRoom({ id: docs.doc, kind: "doc" }, update);
        const comments = Effect.map(dataOf(t, "doc", docs.doc), (data) =>
          listOf(data["blocks"]).map((block) => block["comments"]),
        );
        const bobs = yield* t.spaceOf(t.bobId, launch);
        const seen: Array<unknown> = [];
        for (const role of ["edit", "comment", "view"] as const) {
          yield* t.db(setSpaceMember(bobs, { userId: t.adaId, role }));
          seen.push([role, yield* comments]);
        }
        assert.deepStrictEqual(seen, [
          ["edit", [1, undefined]],
          ["comment", [1, undefined]],
          ["view", [undefined, undefined]],
        ]);

        // By the role she has when it is read, though she had more when the call was checked.
        yield* t.db(setSpaceMember(bobs, { userId: t.adaId, role: "edit" }));
        const workspace = yield* t.db(findAgentWorkspace(t.connection, harbor));
        const access = yield* t.db(findDocAccess(workspace.member, docs.doc));
        const reads = makeAgentReads({
          database: yield* t.db(Database),
          origin: localServerOrigin,
          readSnapshot: () => Effect.succeed(null),
        });
        assert.deepStrictEqual(
          [...(yield* reads.spaceDoc(workspace, access)).openComments],
          [open],
        );
        yield* t.db(setSpaceMember(bobs, { userId: t.adaId, role: "view" }));
        assert.strictEqual(access.docRole, "edit");
        assert.strictEqual((yield* reads.spaceDoc(workspace, access)).openComments.size, 0);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "names what a card shows by its IDs alone, and a picture or preview without a way to it",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const { docs, dm } = t.ids;
        const bob = yield* t.memberOf(t.bobId);
        const hidden = (yield* t.db(createDoc(bob, { title: "secret title" }))).id;
        // Never stored in a Space but by a broken or hostile app.
        const frozen = {
          version: 1,
          copiedAt: "2026-12-01T00:00:00.000Z",
          title: "secret title",
          place: "secret place",
          body: { kind: "text", text: "secret words" },
        };
        const card = (id: string, target: object) => ({
          id,
          type: "card" as const,
          order: `a${id}`,
          box: [0, 0, 320, 200] as const,
          target,
          frozen,
        });
        const board = studioBoardToYDoc({
          ...emptyStudioBoardBody,
          items: [
            card("c", { kind: "doc", docId: hidden }),
            card("d", { kind: "message", channelId: dm, messageId: t.said.dm }),
          ],
        });
        t.fillRoom({ id: docs.whiteboard, kind: "whiteboard" }, Y.encodeStateAsUpdate(board));
        for (const more of [{}, { itemIds: ["c", "d"] }]) {
          const { text, refused } = yield* read(t, "whiteboard", docs.whiteboard, more);
          assert.isFalse(refused);
          assert.include(text, hidden);
          assert.include(text, t.said.dm);
          assert.notInclude(text, "secret");
        }

        const imageId = crypto.randomUUID();
        t.fillRoom(
          { id: docs.doc, kind: "doc" },
          proseOf(
            { type: "docImage", attrs: { imageId, blockId: "picture", alt: "The harbour" } },
            { type: "docLinkPreview", attrs: { blockId: "link", url: "https://zeke.example/a" } },
            paragraph("The end"),
          ),
        );
        const { text } = yield* read(t, "doc", docs.doc);
        assert.include(text, "Picture: The harbour");
        assert.include(text, "https://zeke.example/a");
        assert.notInclude(text, imageId);
        assert.notInclude(text, "/api/");
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "of a workbook with thousands of row heights is read page by page as well",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const { sheets } = t.ids.docs;
        const update = workbookToYjsUpdate({
          schemaVersion: 1,
          sheets: [
            {
              sheetId: "costs",
              name: "Costs",
              index: 0,
              rowHeights: Object.fromEntries(
                Array.from({ length: 50_000 }, (_, at) => [`${at + 1}`, 20 + (at % 100)]),
              ),
              cells: { A1: { input: "First" } },
            },
          ],
          charts: [],
        });
        t.fillRoom({ id: sheets, kind: "sheets" }, update);
        const { pages } = yield* dataOf(t, "sheets", sheets);
        assert.isAbove(Number(pages), 10);
        const last = yield* read(t, "sheets", sheets, { page: pages });
        assert.isBelow(last.text.length, 80_000);
        assert.deepStrictEqual(listOf(last.data["cells"]), [{ cell: "A1", input: "First" }]);
        const some = yield* dataOf(t, "sheets", sheets, { range: "A1:B2" });
        assert.deepStrictEqual(some["rowHeights"], { "1": 20, "2": 21 });
        assert.include(String(some["leftOut"]), "without `range`");
        yield* t.cleanUp;
      }),
    timeout,
  );
});

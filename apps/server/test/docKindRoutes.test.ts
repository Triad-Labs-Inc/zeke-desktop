import { assert, describe, it } from "@effect/vitest";
import { projectDocBlocks } from "@zeke/db";
import { commentMarkAttrKey, docYjsFragmentName } from "@zeke/doc-format";
import { workbookFromYjsUpdate, workbookToYjsUpdate } from "@zeke/doc-format/workbook";
import {
  Doc,
  DocComment,
  DocList,
  docCommentsPath,
  docLiveSocketPath,
  DocNotFound,
  DocVersionList,
  docVersionCopyPath,
  docVersionsPath,
  InboxMarkedAllRead,
  InboxPage,
  InvalidWorkspaceRequest,
  pushDevicesPath,
  SpaceActionNotAllowed,
  spaceDocsPath,
  workspaceDocsPath,
  workspaceInboxMarkAllReadPath,
  workspaceInboxPath,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { type DocKind, docTableFormatVersion, withDocKinds } from "@zeke/shared/docRules";
import { Effect, Option, Predicate } from "effect";
import { Base64 } from "effect/encoding";
import * as Y from "yjs";
import { decodeDocConnectRequest, docConnectionHeader } from "../src/docs/docRoomProtocol.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { newApnsToken } from "./apnsTestKeys.ts";
import { iosDevice, makeConsumer } from "./pushTestKit.ts";
import { get, send } from "./testDocRoutes.ts";
import { bearer, expectJson, jsonRequest, onDatabase, type Team, timeout } from "./testRoutes.ts";
import { withAllKinds, withSpace } from "./testSpaceRoutes.ts";

/**
 * Decks and workbooks through the server's routes, against the real local
 * Postgres with real sessions (see `testRoutes.ts`, `withSpace` in
 * `testSpaceRoutes.ts`): created empty or from a seed, in a Space or
 * private, opened in a room of their kind, copied from a version as the
 * same kind, and kept from the Inbox and phones of clients that never
 * asked for them. The doc rooms are recorded (`testDocRooms.ts`).
 */

/** A workbook-like state: cells in a Yjs map. */
const cells = (values: Record<string, string>) => {
  const doc = new Y.Doc();
  for (const [key, value] of Object.entries(values)) {
    doc.getMap("cells").set(key, value);
  }
  return Y.encodeStateAsUpdate(doc);
};

const cellsOf = (update: Uint8Array) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  return doc.getMap("cells").toJSON();
};

const seedOf = (update: Uint8Array, formatVersion?: number) => ({
  snapshot: Base64.encode(update),
  ...(formatVersion === undefined ? {} : { formatVersion }),
});

const createPrivate = (team: Team, session: TestSession, body: unknown) =>
  send(team, session, "POST", workspaceDocsPath(team.workspaceId), body);

const createInSpace = (team: Team, session: TestSession, spaceId: string, body: unknown) =>
  send(team, session, "POST", spaceDocsPath(team.workspaceId, spaceId), body);

const everyDocOf = (team: Team, session: TestSession) =>
  Effect.flatMap(get(team, session, withAllKinds(workspaceDocsPath(team.workspaceId))), (answer) =>
    Effect.map(expectJson(answer, 200, DocList), (list) => list.docs.map((doc) => doc.id)),
  );

describe("creating a deck or a workbook", () => {
  it.live(
    "makes one empty or seeded, private to its owner or in a Space, of the kind asked",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const made: Array<{ readonly doc: Doc; readonly kind: DocKind }> = [];
          for (const kind of ["slides", "sheets"] as const) {
            const empty = yield* expectJson(
              yield* createPrivate(team, people.editor, { title: "Empty", kind }),
              200,
              Doc,
            );
            const emptyInSpace = yield* expectJson(
              yield* createInSpace(team, people.editor, spaceId, { title: "Empty", kind }),
              200,
              Doc,
            );
            made.push({ doc: empty, kind }, { doc: emptyInSpace, kind });
            assert.strictEqual(empty.spaceId, null);
            assert.strictEqual(emptyInSpace.spaceId, spaceId);
          }
          // An empty one leaves its room alone until someone opens it.
          assert.deepStrictEqual(team.recordedDocRooms.seeds, []);

          const seeded = yield* expectJson(
            yield* createPrivate(team, people.editor, {
              title: "Seeded",
              kind: "sheets",
              seed: seedOf(cells({ A1: "Revenue" })),
            }),
            200,
            Doc,
          );
          const seededInSpace = yield* expectJson(
            yield* createInSpace(team, people.editor, spaceId, {
              title: "Seeded",
              kind: "slides",
              seed: seedOf(cells({ title: "Kickoff" })),
            }),
            200,
            Doc,
          );
          made.push({ doc: seeded, kind: "sheets" }, { doc: seededInSpace, kind: "slides" });
          for (const { doc, kind } of made) {
            assert.strictEqual(doc.kind, kind);
            assert.strictEqual(doc.formatVersion, 1);
          }
          assert.deepStrictEqual(
            team.recordedDocRooms.seeds.map((seed) => ({
              docId: seed.docId,
              kind: seed.kind,
              formatVersion: seed.formatVersion,
              cells: cellsOf(seed.update),
            })),
            [
              { docId: seeded.id, kind: "sheets", formatVersion: 1, cells: { A1: "Revenue" } },
              {
                docId: seededInSpace.id,
                kind: "slides",
                formatVersion: 1,
                cells: { title: "Kickoff" },
              },
            ],
          );
          assert.deepStrictEqual(
            (yield* everyDocOf(team, people.editor)).toSorted(),
            made.map(({ doc }) => doc.id).toSorted(),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a seed it cannot take, creating nothing, and removes a doc whose room refused it",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const withImage = new Y.Doc();
          const image = new Y.XmlElement("docImage");
          withImage.getXmlFragment(docYjsFragmentName).insert(0, [image]);
          image.setAttribute("imageId", crypto.randomUUID());
          const refused = [
            { kind: "sheets", seed: { snapshot: "not base64!" } },
            { kind: "sheets", seed: seedOf(new Uint8Array([0, 0])) },
            { kind: "sheets", seed: seedOf(Uint8Array.from([255, 1, 2, 3])) },
            // A format workbooks do not have yet.
            { kind: "sheets", seed: seedOf(cells({ A1: "x" }), 2) },
            { kind: "doc", seed: seedOf(cells({ A1: "x" }), docTableFormatVersion + 1) },
            // Images belong to another doc.
            { kind: "doc", seed: seedOf(Y.encodeStateAsUpdate(withImage)) },
          ];
          for (const body of refused) {
            yield* expectJson(
              yield* createPrivate(team, people.editor, body),
              400,
              InvalidWorkspaceRequest,
            );
            yield* expectJson(
              yield* createInSpace(team, people.editor, spaceId, body),
              400,
              InvalidWorkspaceRequest,
            );
          }
          assert.deepStrictEqual(yield* everyDocOf(team, people.editor), []);
          assert.deepStrictEqual(team.recordedDocRooms.seeds, []);

          // A viewer is refused before the seed is read, so a bad seed is never decoded.
          yield* expectJson(
            yield* createInSpace(team, people.viewer, spaceId, {
              kind: "sheets",
              seed: { snapshot: "not base64!" },
            }),
            403,
            SpaceActionNotAllowed,
          );

          team.recordedDocRooms.seedAnswer.current = false;
          yield* expectJson(
            yield* createInSpace(team, people.editor, spaceId, {
              kind: "sheets",
              seed: seedOf(cells({ A1: "x" })),
            }),
            503,
            WorkspacesUnavailable,
          );
          const [tried] = team.recordedDocRooms.seeds;
          assert.isDefined(tried);
          assert.deepStrictEqual(team.recordedDocRooms.deleted, [tried?.docId]);
          assert.deepStrictEqual(yield* everyDocOf(team, people.editor), []);
        }),
      ),
    timeout,
  );

  it.live(
    "takes a prose seed's comment marks off, as a version's copy does",
    () =>
      withSpace((team, people) =>
        Effect.gen(function* () {
          const ydoc = new Y.Doc();
          const paragraph = new Y.XmlElement("paragraph");
          const text = new Y.XmlText();
          ydoc.transact(() => {
            ydoc.getXmlFragment(docYjsFragmentName).insert(0, [paragraph]);
            paragraph.insert(0, [text]);
            text.insert(0, "Launch plan");
            text.format(0, 6, { [commentMarkAttrKey("c-1")]: { commentId: "c-1" } });
          });
          yield* expectJson(
            yield* createPrivate(team, people.editor, {
              seed: seedOf(Y.encodeStateAsUpdate(ydoc)),
            }),
            200,
            Doc,
          );
          const [seed] = team.recordedDocRooms.seeds;
          assert.strictEqual(seed?.kind, "doc");
          const copy = new Y.Doc();
          Y.applyUpdate(copy, seed?.update ?? new Uint8Array());
          const copied = copy.getXmlFragment(docYjsFragmentName).get(0);
          const copiedText = copied instanceof Y.XmlElement ? copied.get(0) : undefined;
          const delta: unknown = copiedText instanceof Y.XmlText ? copiedText.toDelta() : null;
          assert.deepStrictEqual(delta, [{ insert: "Launch plan" }]);
        }),
      ),
    timeout,
  );
});

describe("opening a workbook", () => {
  it.live(
    "tells its room the workbook's kind, read from Postgres, so the room refuses a prose connect",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const book = yield* expectJson(
            yield* createInSpace(team, people.editor, spaceId, { kind: "sheets" }),
            200,
            Doc,
          );
          yield* team.fetch(withAllKinds(docLiveSocketPath(team.workspaceId, book.id)), {
            headers: { ...bearer(people.editor.token), upgrade: "websocket" },
          });
          const [connect] = team.recordedDocRooms.connects;
          const request = decodeDocConnectRequest(connect?.headers[docConnectionHeader] ?? "");
          assert.isTrue(Option.isSome(request));
          assert.strictEqual(Option.isSome(request) ? request.value.kind : undefined, "sheets");
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an anchor on a comment on it: the comment is on the workbook as a whole",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const book = yield* expectJson(
            yield* createInSpace(team, people.editor, spaceId, { kind: "sheets" }),
            200,
            Doc,
          );
          const comment = (body: unknown) =>
            send(
              team,
              people.commenter,
              "POST",
              withAllKinds(docCommentsPath(team.workspaceId, book.id)),
              body,
            );
          const anchor = Base64.encode(new Uint8Array([1, 2, 3]));
          yield* expectJson(
            yield* comment({
              body: "Check B2",
              quote: "B2",
              anchor: { start: anchor, end: anchor },
            }),
            400,
            InvalidWorkspaceRequest,
          );
          const made = yield* expectJson(
            yield* comment({ body: "Check B2", quote: "B2" }),
            200,
            DocComment,
          );
          assert.strictEqual(made.body, "Check B2");
          assert.deepStrictEqual(team.recordedDocRooms.commentMarks, []);
        }),
      ),
    timeout,
  );
});

describe("copying a workbook's version", () => {
  it.live(
    "opens it as a new private workbook from the same state; an older client cannot",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const book = yield* expectJson(
            yield* createInSpace(team, people.editor, spaceId, { title: "Budget", kind: "sheets" }),
            200,
            Doc,
          );
          const keptWorkbook = {
            schemaVersion: 1 as const,
            sheets: [
              {
                sheetId: "sheet-1",
                name: "Budget",
                index: 0,
                frozenRows: 1,
                cells: {
                  A1: { input: "Revenue", style: { bold: true } },
                  B1: { input: "42", numberFormat: "$#,##0" },
                  C1: { input: "=B1*2" },
                },
              },
            ],
            charts: [],
          };
          const kept = workbookToYjsUpdate(keptWorkbook);
          yield* onDatabase(
            team.database,
            projectDocBlocks({
              workspaceId: team.workspaceId,
              docId: book.id,
              formatVersion: 1,
              kind: "sheets",
              blocks: [],
              editedAt: new Date(Date.now() + 60_000),
              snapshot: kept,
            }),
          );
          const versions = yield* expectJson(
            yield* get(
              team,
              people.editor,
              withAllKinds(docVersionsPath(team.workspaceId, book.id)),
            ),
            200,
            DocVersionList,
          );
          const [version] = versions.versions;
          if (version === undefined) {
            throw new Error("No version was kept.");
          }
          const copyPath = docVersionCopyPath(team.workspaceId, book.id, version.id);
          yield* expectJson(
            yield* send(team, people.editor, "POST", copyPath, {}),
            404,
            DocNotFound,
          );
          const copy = yield* expectJson(
            yield* send(team, people.editor, "POST", withAllKinds(copyPath), {}),
            200,
            Doc,
          );
          assert.strictEqual(copy.kind, "sheets");
          assert.strictEqual(copy.spaceId, null);
          assert.strictEqual(copy.title, "Budget (copy)");
          const [seed] = team.recordedDocRooms.seeds;
          assert.strictEqual(seed?.docId, copy.id);
          assert.strictEqual(seed?.kind, "sheets");
          assert.deepStrictEqual(
            workbookFromYjsUpdate(seed?.update ?? new Uint8Array()),
            keptWorkbook,
          );
        }),
      ),
    timeout,
  );
});

describe("a workbook's comment for a client that never asked for workbooks", () => {
  it.live(
    "is not in its Inbox or unread count, and its phone is never pushed",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const book = yield* expectJson(
            yield* createInSpace(team, people.editor, spaceId, { kind: "sheets" }),
            200,
            Doc,
          );
          // The mobile app registers as it does today; a newer one names its kinds.
          const olderPhone = newApnsToken();
          const newerPhone = newApnsToken();
          const register = (path: string, token: string) =>
            team.fetch(path, jsonRequest("POST", people.editor.token, iosDevice(token)));
          assert.strictEqual((yield* register(pushDevicesPath, olderPhone)).status, 200);
          assert.strictEqual(
            (yield* register(withDocKinds(pushDevicesPath, ["doc", "sheets"]), newerPhone)).status,
            200,
          );
          yield* expectJson(
            yield* register(`${pushDevicesPath}?kinds=video`, newApnsToken()),
            400,
            InvalidWorkspaceRequest,
          );
          const consumer = yield* makeConsumer(team);
          team.pushJobs.splice(0);

          yield* expectJson(
            yield* send(
              team,
              people.commenter,
              "POST",
              withAllKinds(docCommentsPath(team.workspaceId, book.id)),
              { body: "Check B2", quote: "B2" },
            ),
            200,
            DocComment,
          );
          yield* consumer.deliverQueued;
          assert.deepStrictEqual(
            consumer.docRequests.map((request) => request.token),
            [newerPhone],
          );

          const inbox = (kinds?: ReadonlyArray<DocKind>) =>
            Effect.flatMap(
              get(
                team,
                people.editor,
                workspaceInboxPath(team.workspaceId, {
                  includeDocs: true,
                  ...(kinds === undefined ? {} : { kinds }),
                }),
              ),
              (answer) => expectJson(answer, 200, InboxPage),
            );
          const older = yield* inbox();
          assert.deepStrictEqual(older.items, []);
          assert.strictEqual(older.unreadCount, 0);
          const newer = yield* inbox(["doc", "sheets"]);
          assert.deepStrictEqual(
            newer.items.map((item) => Predicate.isTagged(item, "InboxDocComment")),
            [true],
          );
          assert.strictEqual(newer.unreadCount, 1);

          const markAll = (kinds?: ReadonlyArray<DocKind>) =>
            team.fetch(
              workspaceInboxMarkAllReadPath(team.workspaceId, {
                includeDocs: true,
                ...(kinds === undefined ? {} : { kinds }),
              }),
              jsonRequest("POST", people.editor.token, undefined),
            );
          const marked = yield* expectJson(
            yield* markAll(["doc", "sheets"]),
            200,
            InboxMarkedAllRead,
          );
          assert.strictEqual(marked.unreadCount, 0);
          yield* expectJson(
            yield* get(team, people.editor, `${workspaceInboxPath(team.workspaceId)}?kinds=video`),
            400,
            InvalidWorkspaceRequest,
          );
        }),
      ),
    timeout,
  );
});

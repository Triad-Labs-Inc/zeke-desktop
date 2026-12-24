import { assert, describe, it } from "@effect/vitest";
import { projectDocBlocks } from "@zeke/db";
import { commentMarkAttrKey, docYjsFragmentName } from "@zeke/doc-format";
import {
  Doc,
  DocActionNotAllowed,
  DocNotFound,
  DocVersionDetail,
  DocVersionList,
  DocVersionNotFound,
  docPath,
  docVersionCopyPath,
  docVersionPath,
  docVersionsPath,
  InvalidWorkspaceRequest,
  WorkspaceNotFound,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { docTitleMaxLength } from "@zeke/shared/docRules";
import { Effect, Result } from "effect";
import { Base64 } from "effect/encoding";
import * as Y from "yjs";
import { copyTitleOf } from "../src/docVersionRoutes.ts";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { createDoc, detailsOf, get, listOf, send, shared, user } from "./testDocRoutes.ts";
import { expectJson, onDatabase, type Team, timeout, withTeam } from "./testRoutes.ts";

/**
 * The doc version routes against the real local Postgres with real
 * sessions (see `testRoutes.ts`): Linus owns the doc, Ada may edit it,
 * Grace (an admin) may comment, Vic may only view, and Eve is outside the
 * team. Only Linus and Ada may use a version. The doc rooms are recorded (`testDocRooms.ts`).
 */

type DocsChangedCommand = Extract<RoomCommand, { readonly kind: "DocsChanged" }>;

/** Who each `DocsChanged` the routes told since the last call named, sorted, emptied. */
const docsTold = (team: Team) =>
  team.recordedRooms.told
    .splice(0)
    .map((entry) => entry.command)
    .filter((command): command is DocsChangedCommand => command.kind === "DocsChanged")
    .map((command) => [...command.userIds].toSorted());

/**
 * A doc's whole Yjs state: a paragraph with a comment mark over "Launch"
 * and "plan" in bold, and an element the schema does not know.
 */
const commentedState = () => {
  const ydoc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  const mystery = new Y.XmlElement("mysteryWidget");
  ydoc.transact(() => {
    ydoc.getXmlFragment(docYjsFragmentName).insert(0, [paragraph, mystery]);
    paragraph.setAttribute("blockId", "b-1");
    paragraph.insert(0, [text]);
    text.insert(0, "Launch plan");
    text.format(0, 6, { [commentMarkAttrKey("c-1")]: { commentId: "c-1" } });
    text.format(7, 4, { bold: true });
    mystery.setAttribute("payload", "keep me");
  });
  return Y.encodeStateAsUpdate(ydoc);
};

/** The paragraph's text runs and the unknown element of a whole state. */
const readState = (update: Uint8Array) => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, update);
  const fragment = ydoc.getXmlFragment(docYjsFragmentName);
  const paragraph = fragment.get(0);
  const mystery = fragment.get(1);
  if (!(paragraph instanceof Y.XmlElement) || !(mystery instanceof Y.XmlElement)) {
    throw new Error("The state lost its elements.");
  }
  const text = paragraph.get(0);
  if (!(text instanceof Y.XmlText)) {
    throw new Error("The state lost its text.");
  }
  // `toDelta` is typed `any`.
  const delta: unknown = text.toDelta();
  return {
    blockId: paragraph.getAttribute("blockId"),
    delta,
    mystery: { name: mystery.nodeName, payload: mystery.getAttribute("payload") },
  };
};

/** What {@link readState} reads of {@link commentedState}. */
const commentedRead = {
  blockId: "b-1",
  delta: [
    { insert: "Launch", attributes: { [commentMarkAttrKey("c-1")]: { commentId: "c-1" } } },
    { insert: " " },
    { insert: "plan", attributes: { bold: true } },
  ],
  mystery: { name: "mysteryWidget", payload: "keep me" },
};

const decodeSnapshot = (base64: string) => {
  const decoded = Base64.decode(base64);
  if (Result.isFailure(decoded)) {
    throw new Error("The snapshot is not base64.");
  }
  return decoded.success;
};

/** Keeps a version of `docId` from `snapshot`, as the projection does. */
const keepVersion = (team: Team, docId: string, snapshot: Uint8Array, editedAt: Date) =>
  onDatabase(
    team.database,
    projectDocBlocks({
      kind: "doc",
      workspaceId: team.workspaceId,
      docId,
      formatVersion: 1,
      blocks: [{ blockId: "b-1", kind: "paragraph", text: `Launch plan ${editedAt.getTime()}` }],
      editedAt,
      snapshot,
      versionMinIntervalMs: 0,
    }),
  );

/** Linus's doc with two kept versions, shared with Ada (edit), Grace (comment) and Vic (view). */
const sharedDocWithVersions = (team: Team) =>
  Effect.gen(function* () {
    const vic = yield* team.signIn("Vic");
    yield* team.add(vic, "member");
    const doc = yield* createDoc(team, team.linus, { title: "Launch plan" });
    yield* shared(team, team.linus, doc.id, user(team.ada), "edit");
    yield* shared(team, team.linus, doc.id, user(team.grace), "comment");
    yield* shared(team, team.linus, doc.id, user(vic), "view");
    const base = Date.now() + 60_000;
    yield* keepVersion(team, doc.id, commentedState(), new Date(base));
    yield* keepVersion(team, doc.id, commentedState(), new Date(base + 3_600_000));
    team.recordedRooms.told.splice(0);
    return { docId: doc.id, vic };
  });

const listVersions = (team: Team, session: TestSession, docId: string) =>
  Effect.flatMap(get(team, session, docVersionsPath(team.workspaceId, docId)), (answer) =>
    expectJson(answer, 200, DocVersionList),
  );

const readVersion = (team: Team, session: TestSession, docId: string, versionId: string) =>
  get(team, session, docVersionPath(team.workspaceId, docId, versionId));

const copyVersion = (team: Team, session: TestSession, docId: string, versionId: string) =>
  send(team, session, "POST", docVersionCopyPath(team.workspaceId, docId, versionId), {});

describe("doc version routes", () => {
  it.live(
    "lists and reads versions for the owner and an editor",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDocWithVersions(team);
          for (const session of [team.linus, team.ada]) {
            const listed = yield* listVersions(team, session, docId);
            assert.deepStrictEqual(
              listed.versions.map((version) => version.versionNumber),
              [2, 1],
            );
            assert.strictEqual(listed.versions[0]?.title, "Launch plan");
            assert.strictEqual(listed.versions[0]?.docId, docId);
            const oldest = listed.versions[1];
            if (oldest === undefined) {
              throw new Error("version 1 was not listed");
            }
            const detail = yield* expectJson(
              yield* readVersion(team, session, docId, oldest.id),
              200,
              DocVersionDetail,
            );
            assert.strictEqual(detail.versionNumber, 1);
            assert.strictEqual(detail.formatVersion, 1);
            assert.deepStrictEqual(readState(decodeSnapshot(detail.snapshot)), commentedRead);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "answers 403 to a commenter and a viewer, who could otherwise read text removed before sharing",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId, vic } = yield* sharedDocWithVersions(team);
          const [version] = (yield* listVersions(team, team.linus, docId)).versions;
          if (version === undefined) {
            throw new Error("no versions were kept");
          }
          for (const session of [team.grace, vic]) {
            yield* expectJson(
              yield* get(team, session, docVersionsPath(team.workspaceId, docId)),
              403,
              DocActionNotAllowed,
            );
            yield* expectJson(
              yield* readVersion(team, session, docId, version.id),
              403,
              DocActionNotAllowed,
            );
            yield* expectJson(
              yield* copyVersion(team, session, docId, version.id),
              403,
              DocActionNotAllowed,
            );
          }
          assert.deepStrictEqual(team.recordedDocRooms.seeds, []);
          assert.deepStrictEqual(docsTold(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "answers 404 to strangers, to admins on a Private doc, and for another doc's version",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDocWithVersions(team);
          const [version] = (yield* listVersions(team, team.linus, docId)).versions;
          if (version === undefined) {
            throw new Error("no versions were kept");
          }

          // A Private doc of Linus's: Ada (the workspace's owner) and Grace (an admin) cannot see it.
          const secret = yield* createDoc(team, team.linus, { title: "Secret" });
          yield* keepVersion(team, secret.id, commentedState(), new Date(Date.now() + 60_000));
          const [secretVersion] = (yield* listVersions(team, team.linus, secret.id)).versions;
          if (secretVersion === undefined) {
            throw new Error("the secret doc kept no version");
          }
          for (const session of [team.ada, team.grace, team.mary]) {
            yield* expectJson(
              yield* get(team, session, docVersionsPath(team.workspaceId, secret.id)),
              404,
              DocNotFound,
            );
            yield* expectJson(
              yield* readVersion(team, session, secret.id, secretVersion.id),
              404,
              DocNotFound,
            );
            yield* expectJson(
              yield* copyVersion(team, session, secret.id, secretVersion.id),
              404,
              DocNotFound,
            );
          }
          yield* expectJson(
            yield* get(team, team.eve, docVersionsPath(team.workspaceId, docId)),
            404,
            WorkspaceNotFound,
          );

          // A version id of another doc, or not a uuid, is not found on this one.
          for (const versionId of [secretVersion.id, "not-a-uuid"]) {
            yield* expectJson(
              yield* readVersion(team, team.linus, docId, versionId),
              404,
              DocVersionNotFound,
            );
            yield* expectJson(
              yield* copyVersion(team, team.linus, docId, versionId),
              404,
              DocVersionNotFound,
            );
          }
          yield* expectJson(
            yield* readVersion(team, team.ada, secret.id, version.id),
            404,
            DocNotFound,
          );
          assert.deepStrictEqual(team.recordedDocRooms.seeds, []);
        }),
      ),
    timeout,
  );

  it.live(
    "opens a version as a new Private doc of the caller's, without its comment marks",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDocWithVersions(team);
          const sourceBefore = yield* detailsOf(team, team.linus, docId);
          const [version] = (yield* listVersions(team, team.ada, docId)).versions;
          if (version === undefined) {
            throw new Error("no versions were kept");
          }

          const copy = yield* expectJson(
            yield* copyVersion(team, team.ada, docId, version.id),
            200,
            Doc,
          );
          assert.notStrictEqual(copy.id, docId);
          assert.strictEqual(copy.title, "Launch plan (copy)");
          assert.strictEqual(copy.ownerId, team.ada.user.id);
          assert.isTrue(copy.isOwner);
          assert.isFalse(copy.isShared);
          assert.strictEqual(copy.role, "edit");
          assert.isNull(copy.folderId);
          assert.deepStrictEqual(docsTold(team), [[team.ada.user.id]]);

          // Only the new doc's room was seeded, with the comment mark gone and the rest kept.
          assert.strictEqual(team.recordedDocRooms.seeds.length, 1);
          const [seeded] = team.recordedDocRooms.seeds;
          assert.deepStrictEqual(
            {
              workspaceId: seeded?.workspaceId,
              docId: seeded?.docId,
              format: seeded?.formatVersion,
            },
            { workspaceId: team.workspaceId, docId: copy.id, format: 1 },
          );
          assert.deepStrictEqual(readState(seeded?.update ?? new Uint8Array()), {
            blockId: "b-1",
            delta: [{ insert: "Launch " }, { insert: "plan", attributes: { bold: true } }],
            mystery: { name: "mysteryWidget", payload: "keep me" },
          });

          // The source doc and its versions are untouched.
          assert.deepStrictEqual(yield* detailsOf(team, team.linus, docId), sourceBefore);
          assert.deepStrictEqual(team.recordedDocRooms.connects, []);
          assert.deepStrictEqual(team.recordedDocRooms.deleted, []);
          const reread = yield* expectJson(
            yield* readVersion(team, team.linus, docId, version.id),
            200,
            DocVersionDetail,
          );
          assert.deepStrictEqual(readState(decodeSnapshot(reread.snapshot)), commentedRead);

          // The copy is Ada's alone: in Ada's list, in nobody else's, and hidden from an admin.
          assert.isTrue((yield* listOf(team, team.ada)).docs.some((doc) => doc.id === copy.id));
          assert.isFalse((yield* listOf(team, team.linus)).docs.some((doc) => doc.id === copy.id));
          yield* expectJson(
            yield* get(team, team.grace, docPath(team.workspaceId, copy.id)),
            404,
            DocNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "deletes the new doc again when its room refuses the seed or cannot be reached",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDocWithVersions(team);
          const [version] = (yield* listVersions(team, team.ada, docId)).versions;
          if (version === undefined) {
            throw new Error("no versions were kept");
          }
          const docsBefore = (yield* listOf(team, team.ada)).docs.map((doc) => doc.id);

          for (const answer of [false, "unreachable"] as const) {
            team.recordedDocRooms.seedAnswer.current = answer;
            yield* expectJson(
              yield* copyVersion(team, team.ada, docId, version.id),
              503,
              WorkspacesUnavailable,
            );
          }

          const seededIds = team.recordedDocRooms.seeds.map((seed) => seed.docId);
          assert.strictEqual(seededIds.length, 2);
          assert.notInclude(seededIds, docId);
          // Each blank copy was deleted, and its room told to wipe itself.
          assert.deepStrictEqual(team.recordedDocRooms.deleted, seededIds);
          assert.deepStrictEqual(
            (yield* listOf(team, team.ada)).docs.map((doc) => doc.id),
            docsBefore,
          );
          assert.deepStrictEqual(docsTold(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "answers 404 for a version a newer edit replaced, instead of copying text never previewed",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const doc = yield* createDoc(team, team.linus, { title: "Launch plan" });
          const project = (snapshot: Uint8Array, editedAt: Date) =>
            onDatabase(
              team.database,
              projectDocBlocks({
                kind: "doc",
                workspaceId: team.workspaceId,
                docId: doc.id,
                formatVersion: 1,
                blocks: [{ blockId: "b-1", kind: "paragraph", text: `Plan ${editedAt.getTime()}` }],
                editedAt,
                snapshot,
              }),
            );
          const base = Date.now() + 60_000;
          yield* project(commentedState(), new Date(base));
          const [previewed] = (yield* listVersions(team, team.linus, doc.id)).versions;
          if (previewed === undefined) {
            throw new Error("no version was kept");
          }
          // Another editor's change within the interval replaces version 1.
          yield* project(commentedState(), new Date(base + 30_000));
          const [replaced, ...others] = (yield* listVersions(team, team.linus, doc.id)).versions;
          assert.deepStrictEqual(others, []);
          assert.strictEqual(replaced?.versionNumber, 1);
          assert.notStrictEqual(replaced?.id, previewed.id);

          yield* expectJson(
            yield* readVersion(team, team.linus, doc.id, previewed.id),
            404,
            DocVersionNotFound,
          );
          yield* expectJson(
            yield* copyVersion(team, team.linus, doc.id, previewed.id),
            404,
            DocVersionNotFound,
          );
          assert.deepStrictEqual(team.recordedDocRooms.seeds, []);
        }),
      ),
    timeout,
  );

  it.live(
    "answers 400 for a version whose stored state cannot be read, and creates no doc",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const doc = yield* createDoc(team, team.linus, { title: "Broken" });
          yield* keepVersion(
            team,
            doc.id,
            new Uint8Array([1, 2, 3]),
            new Date(Date.now() + 60_000),
          );
          const [version] = (yield* listVersions(team, team.linus, doc.id)).versions;
          if (version === undefined) {
            throw new Error("no versions were kept");
          }
          const docsBefore = (yield* listOf(team, team.linus)).docs.map((listed) => listed.id);
          const refused = yield* expectJson(
            yield* copyVersion(team, team.linus, doc.id, version.id),
            400,
            InvalidWorkspaceRequest,
          );
          assert.strictEqual(refused.message, "This version could not be read.");
          assert.deepStrictEqual(team.recordedDocRooms.seeds, []);
          assert.deepStrictEqual(
            (yield* listOf(team, team.linus)).docs.map((listed) => listed.id),
            docsBefore,
          );
        }),
      ),
    timeout,
  );
});

describe("copyTitleOf", () => {
  it("adds (copy), names an empty title Untitled, and stays within the title limit", () => {
    assert.strictEqual(copyTitleOf("Plan"), "Plan (copy)");
    assert.strictEqual(copyTitleOf("   "), "Untitled (copy)");
    const long = copyTitleOf("😀".repeat(docTitleMaxLength));
    assert.strictEqual(Array.from(long).length, docTitleMaxLength);
    assert.isTrue(long.endsWith(" (copy)"));
  });
});

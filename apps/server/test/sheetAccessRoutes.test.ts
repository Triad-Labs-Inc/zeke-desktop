import { assert, describe, it } from "@effect/vitest";
import { projectDocBlocks } from "@zeke/db";
import { workbookToYjsUpdate } from "@zeke/doc-format/workbook";
import {
  Doc,
  DocActionNotAllowed,
  DocList,
  DocNotFound,
  DocVersionList,
  docPublicLinkPath,
  docSharePath,
  docVersionCopyPath,
  docVersionPath,
  docVersionsPath,
  spaceDocsPath,
  workspaceDocsPath,
} from "@zeke/shared";
import { Effect } from "effect";
import type { TestSession } from "./testBetterAuth.ts";
import { channel, createChannel, createDoc, get, send, user } from "./testDocRoutes.ts";
import { expectJson, onDatabase, type Team, timeout } from "./testRoutes.ts";
import { withAllKinds, withSpace } from "./testSpaceRoutes.ts";

/**
 * A workbook's sharing and History through the routes, against the real
 * local Postgres with real sessions: a private sheet is its owner's alone
 * (no person, no channel, no public link), a Space sheet shares only
 * through its Space (no public link), and only who may edit a sheet reads
 * or copies its versions; a copy is a new private sheet of the caller's.
 */

const shareTo = (team: Team, session: TestSession, docId: string, body: unknown) =>
  send(team, session, "POST", withAllKinds(docSharePath(team.workspaceId, docId)), body);

const setLink = (team: Team, session: TestSession, docId: string, enabled: boolean) =>
  send(team, session, "POST", withAllKinds(docPublicLinkPath(team.workspaceId, docId)), {
    enabled,
  });

const keptWorkbook = {
  schemaVersion: 1 as const,
  sheets: [
    {
      sheetId: "sheet-1",
      name: "Budget",
      index: 0,
      frozenRows: 0,
      cells: { A1: { input: "Revenue" }, B1: { input: "42" } },
    },
  ],
  charts: [],
};

describe("a private sheet", () => {
  it.live(
    "cannot be shared with a person or a channel, nor given a public link",
    () =>
      withSpace((team, people) =>
        Effect.gen(function* () {
          const sheet = yield* createDoc(team, people.editor, { title: "Budget", kind: "sheets" });
          assert.strictEqual(sheet.kind, "sheets");
          assert.strictEqual(sheet.spaceId, null);
          const launch = yield* createChannel(team, people.editor, "launch", "public");
          yield* expectJson(
            yield* shareTo(team, people.editor, sheet.id, {
              target: user(people.viewer),
              role: "view",
            }),
            403,
            DocActionNotAllowed,
          );
          yield* expectJson(
            yield* shareTo(team, people.editor, sheet.id, {
              target: channel(launch.id),
              role: "view",
            }),
            403,
            DocActionNotAllowed,
          );
          yield* expectJson(
            yield* setLink(team, people.editor, sheet.id, true),
            403,
            DocActionNotAllowed,
          );
          // Still nobody else's: the viewer never lists it.
          const listed = yield* expectJson(
            yield* get(team, people.viewer, withAllKinds(workspaceDocsPath(team.workspaceId))),
            200,
            DocList,
          );
          assert.isFalse(listed.docs.some((doc) => doc.id === sheet.id));
        }),
      ),
    timeout,
  );
});

describe("a Space sheet", () => {
  it.live(
    "cannot be given a public link, by its owner or the Space's creator",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const sheet = yield* expectJson(
            yield* send(team, people.editor, "POST", spaceDocsPath(team.workspaceId, spaceId), {
              title: "Budget",
              kind: "sheets",
            }),
            200,
            Doc,
          );
          for (const session of [people.editor, people.creator]) {
            yield* expectJson(
              yield* setLink(team, session, sheet.id, true),
              403,
              DocActionNotAllowed,
            );
          }
          assert.strictEqual(sheet.hasPublicLink, false);
        }),
      ),
    timeout,
  );
});

describe("a sheet's History", () => {
  it.live(
    "is for who may edit: viewers and commenters are refused, outsiders never see it, and a copy is a private sheet of the editor's",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const sheet = yield* expectJson(
            yield* send(team, people.editor, "POST", spaceDocsPath(team.workspaceId, spaceId), {
              title: "Budget",
              kind: "sheets",
            }),
            200,
            Doc,
          );
          yield* onDatabase(
            team.database,
            projectDocBlocks({
              workspaceId: team.workspaceId,
              docId: sheet.id,
              formatVersion: 1,
              kind: "sheets",
              blocks: [],
              editedAt: new Date(Date.now() + 60_000),
              snapshot: workbookToYjsUpdate(keptWorkbook),
            }),
          );
          const listPath = withAllKinds(docVersionsPath(team.workspaceId, sheet.id));
          const versions = yield* expectJson(
            yield* get(team, people.editor, listPath),
            200,
            DocVersionList,
          );
          const [version] = versions.versions;
          if (version === undefined) {
            throw new Error("No version was kept.");
          }
          const readPath = withAllKinds(docVersionPath(team.workspaceId, sheet.id, version.id));
          const copyPath = withAllKinds(docVersionCopyPath(team.workspaceId, sheet.id, version.id));
          for (const session of [people.viewer, people.commenter]) {
            yield* expectJson(yield* get(team, session, listPath), 403, DocActionNotAllowed);
            yield* expectJson(yield* get(team, session, readPath), 403, DocActionNotAllowed);
            yield* expectJson(
              yield* send(team, session, "POST", copyPath, {}),
              403,
              DocActionNotAllowed,
            );
          }
          yield* expectJson(yield* get(team, people.outsider, listPath), 404, DocNotFound);
          yield* expectJson(
            yield* send(team, people.outsider, "POST", copyPath, {}),
            404,
            DocNotFound,
          );
          const copy = yield* expectJson(
            yield* send(team, people.editor, "POST", copyPath, {}),
            200,
            Doc,
          );
          assert.strictEqual(copy.kind, "sheets");
          assert.strictEqual(copy.spaceId, null);
          assert.isTrue(copy.isOwner);
          assert.notStrictEqual(copy.id, sheet.id);
          // The editor's own: nobody else in the Space lists it.
          const creatorList = yield* expectJson(
            yield* get(team, people.creator, withAllKinds(workspaceDocsPath(team.workspaceId))),
            200,
            DocList,
          );
          assert.isFalse(creatorList.docs.some((doc) => doc.id === copy.id));
        }),
      ),
    timeout,
  );
});

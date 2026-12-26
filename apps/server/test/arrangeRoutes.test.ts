import { assert, describe, it } from "@effect/vitest";
import {
  Doc,
  DocActionNotAllowed,
  DocDetails,
  DocFolder,
  DocFolderNotFound,
  docFolderPlacePath,
  docFolderPositionPath,
  DocNotFound,
  DocPlaceChanged,
  docPositionPath,
  docSpaceFolderPath,
  docSpacePlacePath,
  InvalidWorkspaceRequest,
  SpaceActionNotAllowed,
  SpaceDetails,
  spaceDocsPath,
  SpaceFolder,
  SpaceFolderDeleted,
  SpaceFolderNotFound,
  spaceFolderPath,
  spaceFolderPositionPath,
  spaceFoldersPath,
  SpaceList,
  SpaceNotFound,
  spacePath,
  spacePositionPath,
  workspaceSpacesPath,
} from "@zeke/shared";
import { byOrder } from "@zeke/shared/docOrder";
import { DateTime, Effect } from "effect";
import type { TestSession } from "./testBetterAuth.ts";
import {
  createDoc,
  createFolder,
  detailsOf,
  get,
  listOf,
  remove,
  send,
  shared,
  user,
} from "./testDocRoutes.ts";
import { bodyText, expectJson, jsonRequest, type Team, timeout } from "./testRoutes.ts";
import { createSpace, createSpaceDoc, withSpace } from "./testSpaceRoutes.ts";

/**
 * The routes that arrange docs, folders and Spaces and manage a Space's
 * folders, against the real local Postgres (`testRoutes.ts`): what each
 * answers, whom it tells, and its refusals. The order itself is tested in
 * `packages/db/test/arranging.test.ts`.
 */

/** Everyone each kind of notice told since the last call named, emptied. */
const toldOf = (team: Team) => {
  const told = team.recordedRooms.told.splice(0);
  const to = (kind: "DocsChanged" | "SpacesChanged") =>
    [
      ...new Set(told.flatMap(({ command }) => (command.kind === kind ? command.userIds : []))),
    ].toSorted();
  return {
    docs: to("DocsChanged"),
    spaces: to("SpacesChanged"),
    others: told.filter(
      ({ command }) => command.kind !== "DocsChanged" && command.kind !== "SpacesChanged",
    ).length,
  };
};

const doc = (id: string) => ({ kind: "doc", id }) as const;
const folder = (id: string) => ({ kind: "folder", id }) as const;

const inOrder = (
  items: ReadonlyArray<{
    readonly id: string;
    readonly position?: string | null;
    readonly createdAt: DateTime.Utc;
  }>,
) =>
  items
    .map((item) => ({ ...item, createdAt: DateTime.formatIso(item.createdAt) }))
    .toSorted(byOrder)
    .map((item) => item.id);

const spacesOf = (team: Team, session: TestSession) =>
  Effect.flatMap(get(team, session, workspaceSpacesPath(team.workspaceId)), (answer) =>
    expectJson(answer, 200, SpaceList),
  );

const makeFolder = (team: Team, session: TestSession, spaceId: string, name: string) =>
  Effect.flatMap(
    send(team, session, "POST", spaceFoldersPath(team.workspaceId, spaceId), { name }),
    (answer) => expectJson(answer, 200, SpaceFolder),
  );

describe("the arranging routes", () => {
  it.live(
    "place a person's own docs and folders, telling only them",
    () =>
      withSpace((team, people) =>
        Effect.gen(function* () {
          const mine = people.outsider;
          const one = (yield* createDoc(team, mine, { title: "One" })).id;
          const two = (yield* createDoc(team, mine, { title: "Two" })).id;
          const ops = (yield* createFolder(team, mine, "Ops")).id;
          toldOf(team);
          const own = Effect.map(listOf(team, mine), (list) =>
            inOrder([...list.docs, ...list.folders]),
          );

          const placed = yield* expectJson(
            yield* send(team, mine, "PUT", docPositionPath(team.workspaceId, one), { after: null }),
            200,
            Doc,
          );
          assert.isString(placed.position);
          assert.isNull(placed.spaceFolderId);
          assert.deepStrictEqual(toldOf(team), { docs: [mine.user.id], spaces: [], others: 0 });
          assert.deepStrictEqual(yield* own, [one, ops, two]);

          const placedFolder = yield* expectJson(
            yield* send(team, mine, "PUT", docFolderPositionPath(team.workspaceId, ops), {
              after: doc(two),
            }),
            200,
            DocFolder,
          );
          assert.isString(placedFolder.position);
          assert.deepStrictEqual(toldOf(team), { docs: [mine.user.id], spaces: [], others: 0 });
          assert.deepStrictEqual(yield* own, [one, two, ops]);

          // Where it is already: nothing changes, and nobody is told.
          yield* expectJson(
            yield* send(team, mine, "PUT", docPositionPath(team.workspaceId, two), {
              after: doc(one),
            }),
            200,
            Doc,
          );
          assert.deepStrictEqual(toldOf(team), { docs: [], spaces: [], others: 0 });

          // Shared, it still moves between its owner's folders, for them alone.
          yield* shared(team, mine, one, user(people.viewer), "edit");
          toldOf(team);
          const moved = yield* expectJson(
            yield* send(team, mine, "PUT", docFolderPlacePath(team.workspaceId, one), {
              folderId: ops,
            }),
            200,
            Doc,
          );
          assert.isTrue(moved.isShared);
          assert.strictEqual(moved.folderId, ops);
          assert.deepStrictEqual(toldOf(team), { docs: [mine.user.id], spaces: [], others: 0 });
          const seen = yield* detailsOf(team, people.viewer, one);
          assert.deepStrictEqual([seen.folderId, seen.position], [null, null]);
          yield* expectJson(
            yield* send(team, people.viewer, "PUT", docPositionPath(team.workspaceId, one), {
              after: null,
            }),
            403,
            DocActionNotAllowed,
          );
          yield* expectJson(
            yield* send(team, people.viewer, "PUT", docFolderPositionPath(team.workspaceId, ops), {
              after: null,
            }),
            404,
            DocFolderNotFound,
          );
          yield* expectJson(
            yield* send(team, mine, "PUT", docPositionPath(team.workspaceId, two), {
              after: doc(one),
            }),
            409,
            DocPlaceChanged,
          );
          assert.deepStrictEqual(toldOf(team), { docs: [], spaces: [], others: 0 });
        }),
      ),
    timeout,
  );

  it.live(
    "refuse a doc that is not where the caller has it, telling nobody",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const one = (yield* createSpaceDoc(team, people.creator, spaceId, { title: "One" })).id;
          const drafts = (yield* makeFolder(team, people.editor, spaceId, "Drafts")).id;
          const position = docPositionPath(team.workspaceId, one);
          const inFolder = docSpaceFolderPath(team.workspaceId, one);
          yield* expectJson(
            yield* send(team, people.creator, "PUT", inFolder, { folderId: drafts, spaceId }),
            200,
            Doc,
          );
          toldOf(team);
          // Dropped on top of the Space by someone whose list has it there still.
          yield* expectJson(
            yield* send(team, people.editor, "PUT", position, {
              after: null,
              place: { spaceId, folderId: null },
            }),
            409,
            DocPlaceChanged,
          );
          yield* expectJson(
            yield* send(team, people.editor, "PUT", inFolder, { folderId: null, spaceId: one }),
            409,
            DocPlaceChanged,
          );
          assert.deepStrictEqual(toldOf(team), { docs: [], spaces: [], others: 0 });
          assert.strictEqual((yield* detailsOf(team, people.viewer, one)).spaceFolderId, drafts);
          yield* expectJson(
            yield* send(team, people.editor, "PUT", position, {
              after: null,
              place: { spaceId, folderId: drafts },
            }),
            200,
            Doc,
          );
          yield* expectJson(
            yield* send(team, people.editor, "PUT", position, { after: null, place: "top" }),
            400,
            InvalidWorkspaceRequest,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "manage a Space's folders and its shared order, telling everyone in it",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const everyone = [people.creator, people.editor, people.commenter, people.viewer]
            .map((session) => session.user.id)
            .toSorted();
          const one = (yield* createSpaceDoc(team, people.creator, spaceId, { title: "One" })).id;
          const two = (yield* createSpaceDoc(team, people.creator, spaceId, { title: "Two" })).id;
          toldOf(team);

          const drafts = yield* makeFolder(team, people.editor, spaceId, " Drafts ");
          assert.deepStrictEqual([drafts.name, drafts.position], ["Drafts", null]);
          assert.deepStrictEqual(toldOf(team), { docs: [], spaces: everyone, others: 0 });
          const path = spaceFolderPath(team.workspaceId, spaceId, drafts.id);
          const renamed = yield* expectJson(
            yield* send(team, people.editor, "PATCH", path, { name: "Ideas" }),
            200,
            SpaceFolder,
          );
          assert.strictEqual(renamed.name, "Ideas");
          assert.deepStrictEqual(toldOf(team), { docs: [], spaces: everyone, others: 0 });

          // The editor puts the creator's doc in it.
          const inside = yield* expectJson(
            yield* send(team, people.editor, "PUT", docSpaceFolderPath(team.workspaceId, one), {
              folderId: drafts.id,
            }),
            200,
            Doc,
          );
          assert.strictEqual(inside.spaceFolderId, drafts.id);
          assert.deepStrictEqual(toldOf(team), { docs: everyone, spaces: [], others: 0 });

          const placed = yield* expectJson(
            yield* send(
              team,
              people.editor,
              "PUT",
              spaceFolderPositionPath(team.workspaceId, spaceId, drafts.id),
              { after: doc(two) },
            ),
            200,
            SpaceFolder,
          );
          assert.isString(placed.position);
          assert.deepStrictEqual(toldOf(team), { docs: [], spaces: everyone, others: 0 });
          yield* expectJson(
            yield* send(team, people.editor, "PUT", docPositionPath(team.workspaceId, two), {
              after: folder(drafts.id),
            }),
            200,
            Doc,
          );
          assert.deepStrictEqual(toldOf(team), { docs: everyone, spaces: [], others: 0 });

          // A viewer reads it all, in the list and in the Space's details.
          const [listed] = (yield* spacesOf(team, people.viewer)).spaces;
          assert.deepStrictEqual(
            listed?.folders?.map((each) => each.name),
            ["Ideas"],
          );
          const details = yield* expectJson(
            yield* get(team, people.viewer, spacePath(team.workspaceId, spaceId)),
            200,
            SpaceDetails,
          );
          assert.deepStrictEqual(details.folders, listed?.folders);
          const docs = (yield* listOf(team, people.viewer)).docs;
          assert.deepStrictEqual(
            inOrder([
              ...docs.filter((each) => each.spaceFolderId === null),
              ...(details.folders ?? []),
            ]),
            [drafts.id, two],
          );

          // A new doc, and one from outside, straight into the folder.
          const made = yield* expectJson(
            yield* send(team, people.editor, "POST", spaceDocsPath(team.workspaceId, spaceId), {
              title: "Three",
              folderId: drafts.id,
            }),
            200,
            Doc,
          );
          assert.strictEqual(made.spaceFolderId, drafts.id);
          const outside = yield* createDoc(team, people.editor, { title: "Outside" });
          const movedIn = yield* expectJson(
            yield* send(
              team,
              people.editor,
              "PUT",
              docSpacePlacePath(team.workspaceId, outside.id),
              {
                spaceId,
                folderId: drafts.id,
              },
            ),
            200,
            DocDetails,
          );
          assert.strictEqual(movedIn.spaceFolderId, drafts.id);
          toldOf(team);

          const deleted = yield* expectJson(
            yield* remove(team, people.creator, path),
            200,
            SpaceFolderDeleted,
          );
          assert.strictEqual(deleted.id, drafts.id);
          assert.deepStrictEqual(toldOf(team), { docs: everyone, spaces: everyone, others: 0 });
          assert.isNull((yield* detailsOf(team, people.viewer, one)).spaceFolderId);
        }),
      ),
    timeout,
  );

  it.live(
    "refuse readers, and answer strangers as if nothing were there",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const inSpace = (yield* createSpaceDoc(team, people.creator, spaceId)).id;
          const drafts = (yield* makeFolder(team, people.creator, spaceId, "Drafts")).id;
          const missing = crypto.randomUUID();
          toldOf(team);
          /** Every write of a Space's order and folders, on these ids. */
          const writes = (space: string, folderId: string, docId: string) =>
            [
              ["PUT", docPositionPath(team.workspaceId, docId), { after: null }, "doc"],
              ["PUT", docSpaceFolderPath(team.workspaceId, docId), { folderId: null }, "doc"],
              ["POST", spaceFoldersPath(team.workspaceId, space), { name: "Mine" }, "space"],
              ["PATCH", spaceFolderPath(team.workspaceId, space, folderId), { name: "M" }, "space"],
              ["DELETE", spaceFolderPath(team.workspaceId, space, folderId), {}, "space"],
              [
                "PUT",
                spaceFolderPositionPath(team.workspaceId, space, folderId),
                { after: null },
                "space",
              ],
              ["PUT", spacePositionPath(team.workspaceId, space), { after: null }, "space"],
            ] as const;

          for (const reader of [people.commenter, people.viewer]) {
            for (const [method, path, body] of writes(spaceId, drafts, inSpace)) {
              if (path === spacePositionPath(team.workspaceId, spaceId)) continue;
              yield* expectJson(
                yield* send(team, reader, method, path, body),
                403,
                SpaceActionNotAllowed,
              );
            }
          }
          // The workspace's owner and admin are strangers here too.
          for (const stranger of [team.ada, team.grace, people.outsider]) {
            const real = writes(spaceId, drafts, inSpace);
            const made = writes(missing, missing, missing);
            for (const [index, [method, path, body, of]] of real.entries()) {
              const answer = yield* send(team, stranger, method, path, body);
              const [, missingPath] = made[index] ?? real[index]!;
              const text = yield* bodyText(yield* send(team, stranger, method, missingPath, body));
              assert.strictEqual(yield* bodyText(answer), text, path);
              const again = yield* send(team, stranger, method, path, body);
              yield* of === "doc"
                ? expectJson(again, 404, DocNotFound)
                : expectJson(again, 404, SpaceNotFound);
            }
          }
          for (const [method, path, body] of writes(spaceId, drafts, inSpace)) {
            assert.strictEqual(
              (yield* team.fetch(path, jsonRequest(method, "no-such-token", body))).status,
              401,
            );
          }
          assert.deepStrictEqual(toldOf(team), { docs: [], spaces: [], others: 0 });
          assert.strictEqual(
            (yield* spacesOf(team, people.viewer)).spaces[0]?.folders?.[0]?.name,
            "Drafts",
          );
        }),
      ),
    timeout,
  );

  it.live(
    "refuse a folder or a neighbour from elsewhere, and a body they cannot read",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const editor = people.editor;
          const inSpace = (yield* createSpaceDoc(team, editor, spaceId)).id;
          const drafts = (yield* makeFolder(team, editor, spaceId, "Drafts")).id;
          const other = yield* createSpace(team, people.outsider, "Other");
          const theirs = (yield* makeFolder(team, people.outsider, other.id, "Theirs")).id;
          const own = (yield* createDoc(team, editor, {})).id;
          for (const folderId of [theirs, crypto.randomUUID(), "x"]) {
            for (const [method, path, body] of [
              ["PUT", docSpaceFolderPath(team.workspaceId, inSpace), { folderId }],
              ["POST", spaceDocsPath(team.workspaceId, spaceId), { folderId }],
              ["PUT", docSpacePlacePath(team.workspaceId, own), { spaceId, folderId }],
              ["PATCH", spaceFolderPath(team.workspaceId, spaceId, folderId), { name: "Mine" }],
              ["DELETE", spaceFolderPath(team.workspaceId, spaceId, folderId), {}],
              [
                "PUT",
                spaceFolderPositionPath(team.workspaceId, spaceId, folderId),
                { after: null },
              ],
            ] as const) {
              yield* expectJson(
                yield* send(team, editor, method, path, body),
                404,
                SpaceFolderNotFound,
              );
            }
          }
          // A doc outside a Space has no Space folder.
          yield* expectJson(
            yield* send(team, editor, "PUT", docSpaceFolderPath(team.workspaceId, own), {
              folderId: drafts,
            }),
            403,
            DocActionNotAllowed,
          );
          for (const after of [folder(theirs), doc(own), doc("x")]) {
            for (const path of [
              docPositionPath(team.workspaceId, inSpace),
              spaceFolderPositionPath(team.workspaceId, spaceId, drafts),
            ]) {
              yield* expectJson(
                yield* send(team, editor, "PUT", path, { after }),
                409,
                DocPlaceChanged,
              );
            }
          }
          for (const [method, path, body] of [
            ["PUT", docPositionPath(team.workspaceId, inSpace), {}],
            ["PUT", docPositionPath(team.workspaceId, inSpace), { position: "a0" }],
            ["PUT", spaceFolderPositionPath(team.workspaceId, spaceId, drafts), { after: inSpace }],
            ["PUT", spacePositionPath(team.workspaceId, spaceId), { after: doc(inSpace) }],
            ["PUT", docSpaceFolderPath(team.workspaceId, inSpace), {}],
            ["POST", spaceFoldersPath(team.workspaceId, spaceId), { name: "  " }],
            [
              "PATCH",
              spaceFolderPath(team.workspaceId, spaceId, drafts),
              { name: "x".repeat(101) },
            ],
          ] as const) {
            yield* expectJson(
              yield* send(team, editor, method, path, body),
              400,
              InvalidWorkspaceRequest,
            );
          }
          for (const [method, path] of [
            ["GET", spaceFoldersPath(team.workspaceId, spaceId)],
            ["GET", spaceFolderPath(team.workspaceId, spaceId, drafts)],
            ["POST", docPositionPath(team.workspaceId, inSpace)],
            ["PUT", `${spaceFolderPath(team.workspaceId, spaceId, drafts)}/other`],
            ["PUT", `${spaceFolderPositionPath(team.workspaceId, spaceId, drafts)}/more`],
          ] as const) {
            assert.strictEqual(
              (yield* send(team, editor, method, path, method === "GET" ? undefined : {})).status,
              404,
              path,
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "keep each person's own order of Spaces, a viewer's too, telling only them",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const viewer = people.viewer;
          const second = (yield* createSpace(team, viewer, "Alpha")).id;
          toldOf(team);
          assert.deepStrictEqual(inOrder((yield* spacesOf(team, viewer)).spaces), [
            second,
            spaceId,
          ]);
          const arranged = yield* expectJson(
            yield* send(team, viewer, "PUT", spacePositionPath(team.workspaceId, spaceId), {
              after: null,
            }),
            200,
            SpaceList,
          );
          assert.deepStrictEqual(inOrder(arranged.spaces), [spaceId, second]);
          // By name on the wire still, as older apps are told.
          assert.deepStrictEqual(
            arranged.spaces.map((space) => space.name),
            ["Alpha", "Engineering"],
          );
          assert.deepStrictEqual(toldOf(team), { docs: [], spaces: [viewer.user.id], others: 0 });
          assert.isNull((yield* spacesOf(team, people.creator)).spaces[0]?.position);
          yield* expectJson(
            yield* send(team, viewer, "PUT", spacePositionPath(team.workspaceId, second), {
              after: crypto.randomUUID(),
            }),
            409,
            DocPlaceChanged,
          );
          assert.deepStrictEqual(toldOf(team), { docs: [], spaces: [], others: 0 });
        }),
      ),
    timeout,
  );
});

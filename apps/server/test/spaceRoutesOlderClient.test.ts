import { assert, describe, it } from "@effect/vitest";
import {
  DocDeleted,
  DocDetails,
  DocList,
  docMakePrivatePath,
  docPath,
  docLiveCheckPath,
  docLiveSocketPath,
  DocNotFound,
  InvalidWorkspaceRequest,
  SearchResults,
  SpaceDocList,
  spaceDocsPath,
  workspaceSearchPath,
} from "@zeke/shared";
import { withDocKinds } from "@zeke/shared/docRules";
import { Effect, Predicate } from "effect";
import { createDoc, get, listOf, remove } from "./testDocRoutes.ts";
import { fakeRoomStatus } from "./testRooms.ts";
import { bearer, bodyText, expectJson, jsonHeaders, timeout } from "./testRoutes.ts";
import {
  accessToldTo,
  byUserId,
  createSpaceDoc,
  withAllKinds,
  withSpace,
} from "./testSpaceRoutes.ts";

/**
 * How every doc route treats a client that names no doc kinds (older
 * desktop builds and the mobile app), and the `kinds` a newer one names,
 * against the real local Postgres with real sessions (see `testRoutes.ts`,
 * `withSpace` in `testSpaceRoutes.ts`). The doc rooms are recorded
 * (`testDocRooms.ts`).
 */

describe("a client that names no doc kinds (older desktop builds and the mobile app)", () => {
  it.live(
    "lists, lists a Space, and searches prose docs only; asking for every kind lists them all",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const prose = yield* createSpaceDoc(team, people.editor, spaceId, {
            title: "Alpha prose",
          });
          const deck = yield* createSpaceDoc(team, people.editor, spaceId, {
            title: "Alpha deck",
            kind: "slides",
          });
          const book = yield* createSpaceDoc(team, people.editor, spaceId, {
            title: "Alpha book",
            kind: "sheets",
          });
          const own = yield* createDoc(team, people.editor, { title: "Alpha own", kind: "sheets" });
          const everything = [prose.id, deck.id, book.id, own.id].toSorted();

          // `GET docs` as `listDocs` in the desktop's `docsApi.ts` and the
          // mobile `apiClient.ts` send it: the bearer token, no query.
          const listed = yield* listOf(team, people.editor);
          assert.deepStrictEqual(
            listed.docs.map((doc) => doc.id),
            [prose.id],
          );
          const [listedProse] = listed.docs;
          // A prose doc in a Space lists as shared on an older client.
          assert.strictEqual(listedProse?.kind, "doc");
          assert.strictEqual(listedProse?.spaceId, spaceId);
          assert.isTrue(listedProse?.isShared);
          const all = yield* expectJson(
            yield* get(
              team,
              people.editor,
              withAllKinds(`/api/workspaces/${team.workspaceId}/docs`),
            ),
            200,
            DocList,
          );
          assert.deepStrictEqual(all.docs.map((doc) => doc.id).toSorted(), everything);
          const decks = yield* expectJson(
            yield* get(
              team,
              people.editor,
              `/api/workspaces/${team.workspaceId}/docs?kinds=slides`,
            ),
            200,
            DocList,
          );
          assert.deepStrictEqual(
            decks.docs.map((doc) => doc.id),
            [deck.id],
          );

          const inSpace = (path: string) =>
            Effect.flatMap(get(team, people.viewer, path), (answer) =>
              expectJson(answer, 200, SpaceDocList),
            );
          assert.deepStrictEqual(
            (yield* inSpace(spaceDocsPath(team.workspaceId, spaceId))).docs.map((doc) => doc.id),
            [prose.id],
          );
          assert.deepStrictEqual(
            (yield* inSpace(withAllKinds(spaceDocsPath(team.workspaceId, spaceId)))).docs
              .map((doc) => doc.id)
              .toSorted(),
            [prose.id, deck.id, book.id].toSorted(),
          );

          // Search as `workspaceSearchPath` builds it for both apps today.
          const searched = (path: string) =>
            Effect.flatMap(get(team, people.editor, path), (answer) =>
              Effect.map(expectJson(answer, 200, SearchResults), (results) =>
                results.hits
                  .flatMap((hit) => (Predicate.isTagged(hit, "SearchDocHit") ? [hit] : []))
                  .map((hit) => hit.docId)
                  .toSorted(),
              ),
            );
          assert.deepStrictEqual(
            yield* searched(workspaceSearchPath(team.workspaceId, { q: "alpha", tab: "docs" })),
            [prose.id],
          );
          assert.deepStrictEqual(
            yield* searched(
              workspaceSearchPath(team.workspaceId, {
                q: "alpha",
                tab: "docs",
                kinds: ["doc", "slides", "sheets"],
              }),
            ),
            everything,
          );

          // A kind this server does not know, an empty list or a repeat: 400.
          for (const query of [
            "kinds=video",
            "kinds=",
            "kinds=doc&kinds=slides",
            "kinds=doc,,slides",
          ]) {
            yield* expectJson(
              yield* get(team, people.editor, `/api/workspaces/${team.workspaceId}/docs?${query}`),
              400,
              InvalidWorkspaceRequest,
            );
          }
          yield* expectJson(
            yield* get(
              team,
              people.editor,
              `${workspaceSearchPath(team.workspaceId, { q: "alpha", tab: "docs" })}&kinds=video`,
            ),
            400,
            InvalidWorkspaceRequest,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "cannot open a deck or a workbook by id, its sub-routes or its room, unless it asks for its kind",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const deck = yield* createSpaceDoc(team, people.editor, spaceId, {
            title: "Deck",
            kind: "slides",
          });
          const book = yield* createDoc(team, people.editor, { title: "Book", kind: "sheets" });
          const missing = yield* bodyText(
            yield* get(team, people.editor, docPath(team.workspaceId, crypto.randomUUID())),
          );
          for (const doc of [deck, book]) {
            // `GET docs/<id>` as `getDoc` in both apps sends it.
            const opened = yield* get(team, people.editor, docPath(team.workspaceId, doc.id));
            assert.strictEqual(opened.status, 404);
            assert.strictEqual(yield* bodyText(opened), missing);
            const comments = yield* get(
              team,
              people.editor,
              `${docPath(team.workspaceId, doc.id)}/comments`,
            );
            assert.strictEqual(comments.status, 404);
            // `POST live/check` as `checkDocLive` sends it: bearer, JSON content type, no body.
            yield* expectJson(
              yield* team.fetch(docLiveCheckPath(team.workspaceId, doc.id), {
                method: "POST",
                headers: jsonHeaders(people.editor.token),
              }),
              404,
              DocNotFound,
            );
            // The live socket as `docLiveSocketUrl` addresses it, with the
            // bearer token and the upgrade the apps' sockets send.
            const socket = yield* team.fetch(docLiveSocketPath(team.workspaceId, doc.id), {
              headers: { ...bearer(people.editor.token), upgrade: "websocket" },
            });
            assert.strictEqual(socket.status, 404);
            assert.strictEqual(yield* bodyText(socket), missing);

            // Asking for its kind opens it.
            const asked = withDocKinds(docPath(team.workspaceId, doc.id), [doc.kind]);
            const details = yield* expectJson(
              yield* get(team, people.editor, asked),
              200,
              DocDetails,
            );
            assert.strictEqual(details.kind, doc.kind);
            const live = yield* team.fetch(
              withDocKinds(docLiveSocketPath(team.workspaceId, doc.id), ["doc", doc.kind]),
              { headers: { ...bearer(people.editor.token), upgrade: "websocket" } },
            );
            assert.strictEqual(live.status, fakeRoomStatus);
          }
          assert.deepStrictEqual(
            team.recordedDocRooms.connects.map((connect) => connect.docId),
            [deck.id, book.id],
          );
          assert.deepStrictEqual(team.recordedDocRooms.checks, []);
        }),
      ),
    timeout,
  );

  it.live(
    "cannot delete a deck by id unless it asks for its kind",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const deck = yield* createSpaceDoc(team, people.creator, spaceId, {
            title: "Deck",
            kind: "slides",
          });
          // `DELETE docs/<id>` as `deleteDoc` in both apps sends it today.
          yield* expectJson(
            yield* remove(team, people.creator, docPath(team.workspaceId, deck.id)),
            404,
            DocNotFound,
          );
          const deleted = yield* expectJson(
            yield* remove(
              team,
              people.creator,
              withDocKinds(docPath(team.workspaceId, deck.id), ["doc", "slides"]),
            ),
            200,
            DocDeleted,
          );
          assert.strictEqual(deleted.id, deck.id);
        }),
      ),
    timeout,
  );

  it.live(
    "opens a prose doc in a Space, and its Make private takes the doc out of the Space",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const doc = yield* createSpaceDoc(team, people.editor, spaceId, { title: "Prose" });
          const opened = yield* expectJson(
            yield* get(team, people.viewer, docPath(team.workspaceId, doc.id)),
            200,
            DocDetails,
          );
          assert.strictEqual(opened.role, "view");
          assert.isTrue(opened.isShared);
          const live = yield* team.fetch(docLiveSocketPath(team.workspaceId, doc.id), {
            headers: { ...bearer(people.viewer.token), upgrade: "websocket" },
          });
          assert.strictEqual(live.status, fakeRoomStatus);
          team.recordedDocRooms.accessChanges.splice(0);

          // `POST make-private` as both apps send it: bearer, JSON content type, no body.
          const made = yield* expectJson(
            yield* team.fetch(docMakePrivatePath(team.workspaceId, doc.id), {
              method: "POST",
              headers: jsonHeaders(people.editor.token),
            }),
            200,
            DocDetails,
          );
          assert.isNull(made.spaceId);
          assert.isFalse(made.isShared);
          assert.deepStrictEqual(
            accessToldTo(team)
              .map((entry) => [entry.userId, entry.role])
              .toSorted(byUserId),
            [
              [people.commenter.user.id, null],
              [people.creator.user.id, null],
              [people.editor.user.id, "edit"],
              [people.viewer.user.id, null],
            ].toSorted(byUserId),
          );
          yield* expectJson(
            yield* get(team, people.viewer, docPath(team.workspaceId, doc.id)),
            404,
            DocNotFound,
          );
          const listed = yield* expectJson(
            yield* get(team, people.viewer, spaceDocsPath(team.workspaceId, spaceId)),
            200,
            SpaceDocList,
          );
          assert.deepStrictEqual(listed.docs, []);
        }),
      ),
    timeout,
  );
});

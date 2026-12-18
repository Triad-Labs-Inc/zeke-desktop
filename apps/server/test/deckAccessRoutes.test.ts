import { assert, describe, it } from "@effect/vitest";
import {
  Doc,
  DocActionNotAllowed,
  DocDeleted,
  DocDetails,
  DocList,
  docMakePrivatePath,
  DocNotFound,
  docPath,
  docPublicLinkPath,
  docSharePath,
  docSpacePlacePath,
  WorkspaceActionNotAllowed,
  workspaceDocsPath,
} from "@zeke/shared";
import { Effect } from "effect";
import type { TestSession } from "./testBetterAuth.ts";
import { channel, createChannel, createDoc, get, remove, send, user } from "./testDocRoutes.ts";
import { expectJson, type Team, timeout } from "./testRoutes.ts";
import {
  createSpace,
  createSpaceDoc,
  memberSet,
  withAllKinds,
  withSpace,
} from "./testSpaceRoutes.ts";

/**
 * A deck's sharing and place through the routes, against the real local
 * Postgres with real sessions: a private deck is its owner's alone (no
 * person, no channel, no public link), a Space deck shares only through
 * its Space, only its owner moves it or makes it private, and its owner
 * or its Space's creator deletes it. Nobody outside it opens, lists,
 * renames, moves or deletes it.
 */

const shareTo = (team: Team, session: TestSession, docId: string, body: unknown) =>
  send(team, session, "POST", withAllKinds(docSharePath(team.workspaceId, docId)), body);

const setLink = (team: Team, session: TestSession, docId: string) =>
  send(team, session, "POST", withAllKinds(docPublicLinkPath(team.workspaceId, docId)), {
    enabled: true,
  });

const open = (team: Team, session: TestSession, docId: string) =>
  get(team, session, withAllKinds(docPath(team.workspaceId, docId)));

const rename = (team: Team, session: TestSession, docId: string) =>
  send(team, session, "PATCH", withAllKinds(docPath(team.workspaceId, docId)), {
    title: "Taken",
  });

const moveTo = (team: Team, session: TestSession, docId: string, spaceId: string) =>
  send(team, session, "PUT", withAllKinds(docSpacePlacePath(team.workspaceId, docId)), {
    spaceId,
  });

const makePrivate = (team: Team, session: TestSession, docId: string) =>
  send(team, session, "POST", withAllKinds(docMakePrivatePath(team.workspaceId, docId)), {});

const deleteDeck = (team: Team, session: TestSession, docId: string) =>
  remove(team, session, withAllKinds(docPath(team.workspaceId, docId)));

const listed = (team: Team, session: TestSession, docId: string) =>
  Effect.map(
    Effect.flatMap(
      get(team, session, withAllKinds(workspaceDocsPath(team.workspaceId))),
      (answer) => expectJson(answer, 200, DocList),
    ),
    (list) => list.docs.some((doc) => doc.id === docId),
  );

/** Every way to share a deck, each refused. */
const sharingRefused = (team: Team, session: TestSession, docId: string, channelId: string) =>
  Effect.gen(function* () {
    yield* expectJson(
      yield* shareTo(team, session, docId, { target: user(team.mary), role: "view" }),
      403,
      DocActionNotAllowed,
    );
    yield* expectJson(
      yield* shareTo(team, session, docId, { target: channel(channelId), role: "view" }),
      403,
      DocActionNotAllowed,
    );
    yield* expectJson(yield* setLink(team, session, docId), 403, DocActionNotAllowed);
  });

describe("a private deck", () => {
  it.live(
    "is its owner's alone: no sharing, no public link, and nobody else opens, lists, renames, moves or deletes it",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const deck = yield* createDoc(team, people.editor, { title: "Pitch", kind: "slides" });
          assert.strictEqual(deck.kind, "slides");
          assert.strictEqual(deck.spaceId, null);
          const launch = yield* createChannel(team, people.editor, "launch", "public");
          yield* sharingRefused(team, people.editor, deck.id, launch.id);
          // The workspace's owner and admin, the Space's creator and its other members.
          const others = [team.ada, team.grace, people.creator, people.viewer, people.outsider];
          for (const session of others) {
            yield* expectJson(yield* open(team, session, deck.id), 404, DocNotFound);
            assert.isFalse(yield* listed(team, session, deck.id));
            yield* expectJson(yield* rename(team, session, deck.id), 404, DocNotFound);
            yield* expectJson(yield* moveTo(team, session, deck.id, spaceId), 404, DocNotFound);
            yield* expectJson(yield* makePrivate(team, session, deck.id), 404, DocNotFound);
            yield* expectJson(yield* deleteDeck(team, session, deck.id), 404, DocNotFound);
          }
          // Its owner moves it into a Space they edit in, and it shares through it.
          const moved = yield* expectJson(
            yield* moveTo(team, people.editor, deck.id, spaceId),
            200,
            DocDetails,
          );
          assert.strictEqual(moved.spaceId, spaceId);
          assert.isTrue(yield* listed(team, people.viewer, deck.id));
        }),
      ),
    timeout,
  );

  it.live(
    "is deleted by its owner",
    () =>
      withSpace((team, people) =>
        Effect.gen(function* () {
          const deck = yield* createDoc(team, people.editor, { title: "Pitch", kind: "slides" });
          yield* expectJson(yield* deleteDeck(team, people.editor, deck.id), 200, DocDeleted);
          assert.isFalse(yield* listed(team, people.editor, deck.id));
        }),
      ),
    timeout,
  );
});

describe("a Space deck", () => {
  it.live(
    "shares only through its Space: no person, no channel, no public link, by its owner or the Space's creator",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const deck = yield* createSpaceDoc(team, people.editor, spaceId, {
            title: "Roadmap",
            kind: "slides",
          });
          const launch = yield* createChannel(team, people.editor, "launch", "public");
          for (const session of [people.editor, people.creator]) {
            yield* sharingRefused(team, session, deck.id, launch.id);
          }
          // Nobody outside the Space, the workspace's owner and admin included.
          for (const session of [team.ada, team.grace, people.outsider]) {
            yield* expectJson(yield* open(team, session, deck.id), 404, DocNotFound);
            assert.isFalse(yield* listed(team, session, deck.id));
            yield* expectJson(yield* rename(team, session, deck.id), 404, DocNotFound);
            yield* expectJson(yield* makePrivate(team, session, deck.id), 404, DocNotFound);
            yield* expectJson(yield* deleteDeck(team, session, deck.id), 404, DocNotFound);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "moves to another Space or becomes private only by its owner",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const deck = yield* createSpaceDoc(team, people.editor, spaceId, {
            title: "Roadmap",
            kind: "slides",
          });
          // A second Space everyone edits in, so only the deck's own rule refuses.
          const design = yield* createSpace(team, people.creator, "Design");
          for (const session of [people.editor, people.commenter, people.viewer]) {
            yield* memberSet(team, people.creator, design.id, session.user.id, "edit");
          }
          for (const session of [people.creator, people.commenter, people.viewer]) {
            yield* expectJson(
              yield* moveTo(team, session, deck.id, design.id),
              403,
              DocActionNotAllowed,
            );
            yield* expectJson(yield* makePrivate(team, session, deck.id), 403, DocActionNotAllowed);
          }
          // Another editor in the Space may edit it, but not move it.
          const other = yield* createSpaceDoc(team, people.creator, spaceId, {
            title: "Theirs",
            kind: "slides",
          });
          yield* expectJson(
            yield* moveTo(team, people.editor, other.id, design.id),
            403,
            DocActionNotAllowed,
          );
          yield* expectJson(
            yield* makePrivate(team, people.editor, other.id),
            403,
            DocActionNotAllowed,
          );

          const moved = yield* expectJson(
            yield* moveTo(team, people.editor, deck.id, design.id),
            200,
            DocDetails,
          );
          assert.strictEqual(moved.spaceId, design.id);
          const madePrivate = yield* expectJson(
            yield* makePrivate(team, people.editor, deck.id),
            200,
            DocDetails,
          );
          assert.strictEqual(madePrivate.spaceId, null);
          assert.strictEqual(madePrivate.kind, "slides");
          assert.isFalse(yield* listed(team, people.creator, deck.id));
        }),
      ),
    timeout,
  );

  it.live(
    "is deleted by its owner or the Space's creator, never by another editor, a commenter or a viewer",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const deckOf = (title: string) =>
            Effect.map(
              createSpaceDoc(team, people.editor, spaceId, { title, kind: "slides" }),
              (deck: Doc) => deck.id,
            );
          const first = yield* deckOf("First");
          const second = yield* deckOf("Second");
          const theirs = yield* Effect.map(
            createSpaceDoc(team, people.creator, spaceId, { title: "Theirs", kind: "slides" }),
            (deck) => deck.id,
          );
          for (const session of [people.commenter, people.viewer]) {
            yield* expectJson(
              yield* deleteDeck(team, session, first),
              403,
              WorkspaceActionNotAllowed,
            );
          }
          yield* expectJson(
            yield* deleteDeck(team, people.editor, theirs),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(yield* deleteDeck(team, people.creator, first), 200, DocDeleted);
          yield* expectJson(yield* deleteDeck(team, people.editor, second), 200, DocDeleted);
        }),
      ),
    timeout,
  );
});

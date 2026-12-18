import { assert, describe, it } from "@effect/vitest";
import {
  findDocAccess,
  findWorkspaceMember,
  getDocVersion,
  listDocBlocks,
  listDocVersions,
} from "@zeke/db";
import { deckFromYjsUpdate, readDeckFromYDoc, writeDeckToYDoc } from "@zeke/doc-format/deck";
import { SearchResults, workspaceSearchPath } from "@zeke/shared";
import { encodeDocSyncFrame } from "@zeke/shared/docSyncProtocol";
import {
  defaultStudioSlideTheme,
  type StudioSlide,
  type StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import { Effect, Predicate } from "effect";
import * as Y from "yjs";
import type { DocProjectionJob } from "../src/docs/docProjectionJobs.ts";
import { makeDocProjection } from "../src/docs/docProjectionService.ts";
import { makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import { makeDocRoomStorage } from "../src/docs/docRoomStorage.ts";
import { makeSocket } from "./testDocRoom.ts";
import { createDoc } from "./testDocRoutes.ts";
import { makeSql } from "./testDocRoomSql.ts";
import { bearer, expectJson, onDatabase, type Team, timeout, withTeam } from "./testRoutes.ts";
import { withAllKinds } from "./testSpaceRoutes.ts";

/**
 * The doc projection consumer for a deck: its room (`docRoomCore.ts` over
 * `node:sqlite`) edited with plain Yjs updates in the deck layout
 * (`deckYjsLayout.ts` in `@zeke/doc-format`), its snapshot, the consumer
 * against the real local Postgres, and search finding the deck's text.
 */

const start = 1_800_000_000_000;

const slideWith = (id: string, text: string, notes: string): StudioSlide => ({
  id,
  notes,
  elements: [
    {
      id: `${id}-text`,
      kind: "text",
      x: 0,
      y: 0,
      width: 600,
      height: 100,
      paragraphs: [{ runs: [{ text }] }],
    },
  ],
});

/** Ada's deck, and a slides room for it with Ada connected to edit. */
const deckWithRoom = (team: Team) =>
  Effect.gen(function* () {
    const doc = yield* createDoc(team, team.ada, { title: "Roadmap", kind: "slides" });
    const storage = makeDocRoomStorage(makeSql().sql);
    const socket = makeSocket();
    const core = makeDocRoomCore({ storage, sockets: () => [socket] });
    const request = {
      workspaceId: team.workspaceId,
      docId: doc.id,
      userId: team.ada.user.id,
      userName: "Ada",
      sessionId: "session-ada",
      sessionExpiresAt: start + 24 * 60 * 60_000,
      role: "edit" as const,
      formatVersion: 1,
      readAtMicros: start * 1000,
      spaceId: null,
      kind: "slides" as const,
    };
    assert.deepStrictEqual(core.admit(request, start), { kind: "admitted" });
    core.open(socket, request, start);
    const ydoc = new Y.Doc();
    /** Writes `slides` as Ada's editor would and sends the change. */
    const setSlides = (slides: ReadonlyArray<StudioSlide>, now: number) => {
      const before = Y.encodeStateVector(ydoc);
      const deck: StudioSlidesDeck = {
        schemaVersion: 2,
        width: 1280,
        height: 720,
        theme: defaultStudioSlideTheme,
        slides,
      };
      writeDeckToYDoc(ydoc, deck, readDeckFromYDoc(ydoc));
      const update = Y.encodeStateAsUpdate(ydoc, before);
      core.receive(socket, encodeDocSyncFrame({ kind: "Update", clientSeq: 0, update }), now);
    };
    const projection = makeDocProjection({
      readSnapshot: () => Effect.sync(() => core.readSnapshot()),
      docDeleted: () => Effect.void,
      run: (query) => onDatabase(team.database, query),
      docsChanged: () => Effect.void,
    });
    const job: DocProjectionJob = { kind: "project", workspaceId: team.workspaceId, docId: doc.id };
    const accessOf = Effect.flatMap(
      findWorkspaceMember({ workspaceId: team.workspaceId, userId: team.ada.user.id }),
      (member) => findDocAccess(member, doc.id),
    );
    const readable = onDatabase(
      team.database,
      Effect.gen(function* () {
        const access = yield* accessOf;
        const versions = yield* listDocVersions(access);
        const kept = [];
        for (const version of versions) {
          const found = yield* getDocVersion(access, version.id);
          kept.push(deckFromYjsUpdate(found.snapshot).slides.map((slide) => slide.id));
        }
        return {
          blocks: (yield* listDocBlocks(access)).map(({ blockId, kind, text }) => ({
            blockId,
            kind,
            text,
          })),
          versions: kept,
        };
      }),
    );
    /** The docs Ada finds for `q`, as a client that opens decks. */
    const found = (q: string) =>
      Effect.gen(function* () {
        const results = yield* expectJson(
          yield* team.fetch(
            withAllKinds(workspaceSearchPath(team.workspaceId, { q, tab: "docs" })),
            {
              headers: bearer(team.ada.token),
            },
          ),
          200,
          SearchResults,
        );
        return results.hits.flatMap((hit) =>
          Predicate.isTagged(hit, "SearchDocHit") ? [hit.docId] : [],
        );
      });
    return { docId: doc.id, setSlides, projection, job, readable, found };
  });

describe("projecting a deck", () => {
  it.live(
    "reads its slides' text and notes into blocks that search finds, and keeps a version of each edit",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const room = yield* deckWithRoom(team);
          room.setSlides(
            [slideWith("slide-1", "Quarterly kestrel", "Mention the osprey")],
            start + 1,
          );
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");
          const first = {
            blockId: "slide-1",
            kind: "paragraph",
            text: "Quarterly kestrel\nMention the osprey",
          };
          assert.deepStrictEqual(yield* room.readable, {
            blocks: [first],
            versions: [["slide-1"]],
          });
          // Text on a slide and in its speaker notes both find the deck.
          assert.deepStrictEqual(yield* room.found("kestrel"), [room.docId]);
          assert.deepStrictEqual(yield* room.found("osprey"), [room.docId]);

          // A later edit, past the versions' interval, keeps one more.
          room.setSlides(
            [
              slideWith("slide-1", "Quarterly kestrel", "Mention the osprey"),
              slideWith("slide-2", "Heron budget", ""),
            ],
            start + 120_000,
          );
          assert.strictEqual(yield* room.projection.handle(room.job), "ack");
          assert.deepStrictEqual(yield* room.readable, {
            blocks: [first, { blockId: "slide-2", kind: "paragraph", text: "Heron budget" }],
            versions: [["slide-1", "slide-2"], ["slide-1"]],
          });
          assert.deepStrictEqual(yield* room.found("heron"), [room.docId]);
        }),
      ),
    timeout,
  );
});

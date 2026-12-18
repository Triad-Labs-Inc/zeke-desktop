import { assert, describe, it } from "@effect/vitest";
import { docSyncCloseCodes } from "@zeke/shared/docSyncProtocol";
import { Effect } from "effect";
import { afterEach } from "vitest";
import { DocSync } from "../src/main/docs/DocSync.ts";
import { grace } from "./accountsFakes.ts";
import { removeCacheFolders } from "./cacheFakes.ts";
import { adaWorld, cachedDoc, openAsAda, run, waitForState } from "./docSyncFakes.ts";
import { waitUntil } from "./liveFakes.ts";

/**
 * Presence through the open doc's sync (`DocSync.ts`): who is here and
 * the cursors pass between the room and the window in memory only.
 */

afterEach(removeCacheFolders);

describe("DocSync presence", () => {
  it.effect("passes presence both ways in memory, and forgets it when the room drops", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          const { sessionId } = yield* openAsAda(setup, setup.notes);
          yield* waitForState(events, "live", (state) => state.status === "live");
          const docSync = yield* DocSync;
          yield* docSync.sendCursor(sessionId, { kind: "text", anchor: "AQID", head: "AQID" });
          const socket = setup.room.openSockets(setup.notes.id)[0];
          yield* waitUntil("the cursor sent", () =>
            (socket?.received ?? []).some(
              (frame) => typeof frame !== "string" && frame.kind === "Cursor",
            ),
          );
          const people = [{ userId: grace.id, name: "Grace" }];
          socket?.send({ kind: "Presence", people, cursorConnections: ["c-grace"] });
          yield* waitUntil("presence forwarded", () =>
            events.some(
              (event) =>
                event.kind === "presence" &&
                event.people.length === 1 &&
                event.cursorConnections[0] === "c-grace",
            ),
          );
          const unsentBefore = (yield* cachedDoc(setup, setup.notes)).unsent.length;
          setup.room.closeAll(setup.notes.id, docSyncCloseCodes.checkAgain);
          yield* waitUntil("presence cleared", () => {
            const last = events.findLast((event) => event.kind === "presence");
            return (
              last?.kind === "presence" &&
              last.people.length === 0 &&
              last.cursorConnections.length === 0
            );
          });
          // Nothing of it reached the cache.
          assert.strictEqual((yield* cachedDoc(setup, setup.notes)).unsent.length, unsentBefore);
          // The window's cursor goes again on the next connection.
          yield* waitUntil("a new socket sent the cursor again", () =>
            setup.room
              .openSockets(setup.notes.id)
              .some((next) =>
                next.received.some((frame) => typeof frame !== "string" && frame.kind === "Cursor"),
              ),
          );
        }),
      );
    }),
  );

  it.effect("passes a deck's slide places both ways, and clears them", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          const { sessionId } = yield* openAsAda(setup, setup.notes);
          yield* waitForState(events, "live", (state) => state.status === "live");
          const docSync = yield* DocSync;
          const typing = {
            slideId: "slide-revenue",
            objectIds: ["el-side"],
            text: { objectId: "el-side", anchor: 4, head: 9 },
          };
          yield* docSync.sendCursor(sessionId, { kind: "slides", slides: typing });
          const socket = setup.room.openSockets(setup.notes.id)[0];
          yield* waitUntil("the slide place sent", () =>
            (socket?.received ?? []).some(
              (frame) =>
                typeof frame !== "string" &&
                frame.kind === "Cursor" &&
                frame.slides?.text?.head === 9 &&
                frame.anchor === null,
            ),
          );

          // Grace's place reaches the window, then clears.
          const people = [{ userId: grace.id, name: "Grace" }];
          socket?.send({ kind: "Presence", people, cursorConnections: ["c-grace"] });
          const graces = { slideId: "slide-close", objectIds: ["el-a", "el-b"], text: null };
          socket?.send({
            kind: "RemoteCursor",
            connectionId: "c-grace",
            userId: grace.id,
            name: "Grace",
            anchor: null,
            head: null,
            slides: graces,
          });
          yield* waitUntil("Grace's slide forwarded", () =>
            events.some(
              (event) =>
                event.kind === "cursor" &&
                event.cursor.connectionId === "c-grace" &&
                event.cursor.slides?.slideId === "slide-close" &&
                event.cursor.slides.objectIds.length === 2,
            ),
          );
          socket?.send({
            kind: "RemoteCursor",
            connectionId: "c-grace",
            userId: grace.id,
            name: "Grace",
            anchor: null,
            head: null,
          });
          yield* waitUntil("Grace's slide cleared", () => {
            const last = events.findLast((event) => event.kind === "cursor");
            return (
              last?.kind === "cursor" &&
              last.cursor.connectionId === "c-grace" &&
              last.cursor.slides === undefined
            );
          });

          // Leaving the deck clears this window's place for the others.
          yield* docSync.sendCursor(sessionId, null);
          yield* waitUntil("the cleared place sent", () => {
            const last = (socket?.received ?? []).findLast(
              (frame) => typeof frame !== "string" && frame.kind === "Cursor",
            );
            return (
              last !== undefined &&
              typeof last !== "string" &&
              last.kind === "Cursor" &&
              last.slides === undefined &&
              last.anchor === null
            );
          });
        }),
      );
    }),
  );
});

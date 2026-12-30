import { assert, describe, it } from "@effect/vitest";
import { docMaxUpdateBytes, docSendDelayMillis } from "@zeke/doc-sync";
import { Doc, docLiveCheckPath } from "@zeke/shared";
import { docFormatVersion } from "@zeke/shared/docRules";
import { docMaxEncodedBytes, docSyncCloseCodes } from "@zeke/shared/docSyncProtocol";
import { Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { afterEach } from "vitest";
import * as Y from "yjs";
import type { DocSessionEvent } from "../src/docsIpc.ts";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { docNotices } from "../src/main/docs/docNotices.ts";
import { DocSync } from "../src/main/docs/DocSync.ts";
import { ada, settle, holdRequests, json, requestUrl, waitForView } from "./accountsFakes.ts";
import { removeCacheFolders } from "./cacheFakes.ts";
import { docText, type FakeDoc, updatesOn } from "./docsFakes.ts";
import { fakeDoc } from "./fakeDocs.ts";
import {
  adaWorld,
  cachedDoc,
  gracesDoc,
  lastState,
  openAsAda,
  run,
  type Setup,
  waitForState,
} from "./docSyncFakes.ts";
import { waitUntil } from "./liveFakes.ts";

/**
 * The open doc's sync in the main process (`DocSync.ts`), over the fake
 * server, the fake doc room and a real cache file: opening from the cache
 * at once, co-editing with the room, edits made offline sent and
 * acknowledged on reconnect, a role taken down, access lost or the doc
 * deleted (with and without unsent edits, and saving them as a copy), a
 * newer format, and the heartbeat and the regular check.
 */

afterEach(removeCacheFolders);

/** The window's copy of the open doc, kept from the events as PR 9's window will keep it. */
const makeWindow = (events: Array<DocSessionEvent>) => {
  const window = { ydoc: new Y.Doc(), read: 0, sessionId: "" };
  return Object.assign(window, {
    /** Applies the events not applied yet. */
    catchUp: () => {
      for (const event of events.slice(window.read)) {
        if (event.kind === "snapshot") {
          window.sessionId = event.sessionId;
          window.ydoc = new Y.Doc();
          Y.applyUpdate(window.ydoc, event.update);
        } else if (event.kind === "update" && event.sessionId === window.sessionId) {
          Y.applyUpdate(window.ydoc, event.update);
        }
      }
      window.read = events.length;
    },
    /** The person types `text` at the end; answers the update the window sends. */
    type: (text: string) => {
      const before = Y.encodeStateVector(window.ydoc);
      const field = window.ydoc.getText("t");
      field.insert(field.length, text);
      return Y.encodeStateAsUpdate(window.ydoc, before);
    },
    text: () => docText(window.ydoc),
  });
};

/** Types `text` in the window and hands the update to main, as the preload's `send` does. */
const typeInWindow = (window: ReturnType<typeof makeWindow>, text: string) =>
  Effect.gen(function* () {
    const docSync = yield* DocSync;
    yield* docSync.applyLocalUpdate(window.sessionId, window.type(text));
    // The send waits a moment, so a burst leaves as one frame.
    yield* settle;
    yield* TestClock.adjust(docSendDelayMillis);
    yield* settle;
  });

/** `doc` as the server lists it to Ada. */
const listedDoc = (doc: FakeDoc): Doc =>
  Schema.decodeSync(Doc)(
    fakeDoc(doc.id, doc.title, {
      kind: doc.kind ?? "doc",
      spaceId: null,
      ownerId: doc.ownerId,
      ownerName: "Owner",
      isOwner: doc.ownerId === ada.id,
      isShared: doc.access.size > 0,
      role: doc.ownerId === ada.id ? "edit" : (doc.access.get(ada.id) ?? "view"),
      formatVersion: doc.formatVersion,
    }),
  );

/**
 * The workspace's doc list in the cache, as `Docs` keeps it: how an open
 * doc knows Ada's role on it before the room says, so she can edit offline.
 */
const listInCache = (setup: Setup, docs: ReadonlyArray<FakeDoc>) =>
  Effect.gen(function* () {
    yield* (yield* Cache).saveDocList(ada.id, setup.engine, {
      docs: docs.map(listedDoc),
      folders: [],
    });
  });

/**
 * The doc's live check answers 401 while `/api/me` still confirms the
 * token: a server that lags or errs. Answers a switch to stop it.
 */
const refuseDocChecks = (setup: Setup, doc: FakeDoc) => {
  const answering = setup.world.server.answer;
  let refusing = true;
  setup.world.server.answer = async (input, init) =>
    refusing && requestUrl(input).pathname === docLiveCheckPath(setup.engine, doc.id)
      ? json(401, { _tag: "NotSignedIn", message: "Sign in." })
      : answering(input, init);
  return {
    stop: () => {
      refusing = false;
    },
  };
};

const textOf = (snapshot: Uint8Array) => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, snapshot);
  return docText(ydoc);
};

describe("DocSync", () => {
  it.effect(
    "opens from the room and co-edits: the room's edits reach the window, its edits the room",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        setup.room.edit(setup.notes.id, (ydoc) => ydoc.getText("t").insert(0, "Hi"));
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            const opened = yield* openAsAda(setup, setup.notes);
            // At once, before any network answer: this computer had nothing yet.
            assert.strictEqual(textOf(opened.snapshot), "");
            assert.strictEqual(events[0]?.kind, "snapshot");
            const window = makeWindow(events);
            yield* waitForState(
              events,
              "live and synced",
              (state) => state.status === "live" && state.synced,
            );
            window.catchUp();
            assert.strictEqual(window.text(), "Hi");
            assert.isTrue(lastState(events)?.canEdit);

            // Grace types in the room.
            const updatesBefore = events.filter((event) => event.kind === "update").length;
            setup.room.edit(setup.notes.id, (ydoc) => ydoc.getText("t").insert(2, " there"));
            yield* waitUntil(
              "the room's edit forwarded",
              () => events.filter((event) => event.kind === "update").length > updatesBefore,
            );
            window.catchUp();
            assert.strictEqual(window.text(), "Hi there");

            // Ada types: sent with its seq, acknowledged, taken out of the cache.
            yield* typeInWindow(window, "!");
            yield* waitForState(events, "acknowledged", (state) => state.unsentCount === 0);
            assert.strictEqual(docText(setup.room.ydocOf(setup.notes.id)), "Hi there!");
            const updates = updatesOn(setup.room.openSockets(setup.notes.id)[0]);
            assert.strictEqual(updates.length, 1);
            assert.isAbove(updates[0]?.clientSeq ?? 0, 0);
            assert.deepStrictEqual((yield* cachedDoc(setup, setup.notes)).unsent, []);
            // The window's own edit never comes back to it.
            assert.isFalse(
              events.some((event) => event.kind === "update" && textOf(event.update).includes("!")),
            );
          }),
        );
      }),
  );

  it.effect(
    "opens offline from the cache at once, and sends what was typed offline on reconnect",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        setup.room.hang = true;
        // Typed while the room was out of reach: durable in the cache.
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            yield* listInCache(setup, [setup.notes]);
            yield* openAsAda(setup, setup.notes);
            const window = makeWindow(events);
            window.catchUp();
            yield* typeInWindow(window, "Offline words");
            yield* waitForState(events, "one unsent edit", (state) => state.unsentCount === 1);
            assert.strictEqual(lastState(events)?.status, "connecting");
          }),
        );
        const kept = yield* run(setup, () => cachedDoc(setup, setup.notes));
        assert.strictEqual(kept.unsent.length, 1);

        // A new start, still offline: the doc shows at once from the cache.
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            const opened = yield* openAsAda(setup, setup.notes);
            assert.strictEqual(textOf(opened.snapshot), "Offline words");
            assert.strictEqual(opened.state.unsentCount, 1);
            // The network comes back: the try times out, the check passes,
            // and the next try opens after a pause.
            setup.room.hang = false;
            yield* TestClock.adjust("16 seconds");
            yield* settle;
            yield* TestClock.adjust("3 seconds");
            yield* waitForState(
              events,
              "sent and acknowledged",
              (state) => state.unsentCount === 0,
            );
            assert.strictEqual(docText(setup.room.ydocOf(setup.notes.id)), "Offline words");
            assert.deepStrictEqual((yield* cachedDoc(setup, setup.notes)).unsent, []);
          }),
        );
      }),
  );

  it.effect("merges edits made offline with the room's own on reconnect", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.room.edit(setup.notes.id, (ydoc) => ydoc.getText("t").insert(0, "A"));
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          yield* openAsAda(setup, setup.notes);
          const window = makeWindow(events);
          yield* waitForState(events, "synced", (state) => state.synced);
          window.catchUp();
          // The connection drops; both sides edit apart.
          setup.room.hang = true;
          setup.room.closeAll(setup.notes.id, 1006);
          yield* waitForState(events, "offline", (state) => state.status !== "live");
          setup.room.edit(setup.notes.id, (ydoc) => ydoc.getText("t").insert(0, "R"));
          yield* typeInWindow(window, "W");
          setup.room.hang = false;
          yield* TestClock.adjust("16 seconds");
          yield* settle;
          yield* TestClock.adjust("5 seconds");
          yield* waitForState(
            events,
            "merged",
            (state) => state.status === "live" && state.unsentCount === 0,
          );
          yield* waitUntil("the room's edit forwarded", () => {
            window.catchUp();
            return window.text().length === 3;
          });
          assert.strictEqual(window.text(), docText(setup.room.ydocOf(setup.notes.id)));
          assert.sameMembers(window.text().split(""), ["R", "A", "W"]);
        }),
      );
    }),
  );

  it.effect("keeps unsent edits as a read-only conflict when the role goes down to view", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const plan = gracesDoc(setup, "edit");
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          setup.room.noAcks = true;
          yield* openAsAda(setup, plan);
          const window = makeWindow(events);
          yield* waitForState(events, "live", (state) => state.status === "live");
          window.catchUp();
          yield* typeInWindow(window, "Mine");
          yield* waitForState(events, "unsent", (state) => state.unsentCount === 1);
          setup.room.setRole(plan.id, ada.id, "view");
          yield* waitForState(events, "read-only", (state) => state.unsentConflict === "read-only");
          const conflict = lastState(events);
          assert.isFalse(conflict?.canEdit);
          assert.strictEqual(conflict?.role, "view");
          assert.strictEqual(conflict?.unsentCount, 1);
          assert.strictEqual((yield* cachedDoc(setup, plan)).unsent.length, 1);
          // A further edit from the window is refused, not queued.
          yield* typeInWindow(window, "More");
          assert.strictEqual(lastState(events)?.unsentCount, 1);

          // Discarding starts the doc over from the room's copy.
          yield* (yield* DocSync).discardUnsentDocUpdates(ada.id, setup.engine, plan.id);
          yield* waitForState(events, "no conflict", (state) => state.unsentConflict === null);
          assert.deepStrictEqual((yield* cachedDoc(setup, plan)).unsent, []);
          assert.isTrue(events.filter((event) => event.kind === "snapshot").length >= 2);
        }),
      );
    }),
  );

  it.effect(
    "drops a workbook's edits the room refuses when the role goes down, starting over from the room's copy",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const book = gracesDoc(setup, "edit");
        book.kind = "sheets";
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            const docSync = yield* DocSync;
            yield* openAsAda(setup, book);
            yield* docSync.docsListed(ada.id, setup.engine, [listedDoc(book)]);
            const window = makeWindow(events);
            yield* waitForState(events, "live", (state) => state.status === "live");
            window.catchUp();
            // Typed, kept here, and not sent yet when the role goes down.
            yield* docSync.applyLocalUpdate(window.sessionId, window.type("Mine"));
            yield* waitForState(events, "unsent", (state) => state.unsentCount === 1);
            const snapshotsBefore = events.filter((event) => event.kind === "snapshot").length;
            setup.room.setRole(book.id, ada.id, "view");

            // Never a conflict to rescue: the edit goes, and the copy starts over.
            yield* waitUntil(
              "a fresh copy, live again as a viewer",
              () =>
                events.filter((event) => event.kind === "snapshot").length > snapshotsBefore &&
                lastState(events)?.status === "live" &&
                lastState(events)?.role === "view",
            );
            const state = lastState(events);
            assert.strictEqual(state?.unsentCount, 0);
            assert.strictEqual(state?.unsentConflict, null);
            assert.isFalse(state?.canEdit);
            assert.deepStrictEqual((yield* cachedDoc(setup, book)).unsent, []);
            window.catchUp();
            assert.strictEqual(window.text(), "");
            assert.strictEqual(docText(setup.room.ydocOf(book.id)), "");
            // The refused edit never went to the room.
            yield* TestClock.adjust(docSendDelayMillis);
            yield* settle;
            assert.strictEqual(docText(setup.room.ydocOf(book.id)), "");
          }),
        );
      }),
  );

  it.effect(
    "keeps a workbook's unsent edits for a rescue when access is removed while open, and saves them as a private workbook",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const book = gracesDoc(setup, "edit");
        book.kind = "sheets";
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            const docSync = yield* DocSync;
            setup.room.noAcks = true;
            yield* openAsAda(setup, book);
            yield* docSync.docsListed(ada.id, setup.engine, [listedDoc(book)]);
            const window = makeWindow(events);
            yield* waitForState(events, "live", (state) => state.status === "live");
            window.catchUp();
            yield* typeInWindow(window, "Q3 figures");
            yield* waitForState(events, "one unsent edit", (state) => state.unsentCount === 1);
            setup.room.setRole(book.id, ada.id, null);
            yield* waitForState(events, "access ended", (state) => state.status === "access-ended");
            // Kept, never dropped as a lowered role's edits are.
            yield* TestClock.adjust("2 minutes");
            yield* settle;
            assert.include(lastState(events), { hasUnsentRescue: true, unsentCount: 1 });
            assert.strictEqual((yield* cachedDoc(setup, book)).unsent.length, 1);

            setup.room.noAcks = false;
            const saved = yield* docSync.saveUnsentDocCopy(ada.id, setup.engine, book.id, "Budget");
            if (saved.status !== "done") throw new Error(saved.message);
            assert.strictEqual(saved.value.doc.kind, "sheets");
            assert.strictEqual(saved.value.doc.spaceId, null);
            assert.isFalse(saved.value.doc.isShared);
            assert.isTrue(saved.value.doc.isOwner);
            assert.strictEqual(docText(setup.room.ydocOf(saved.value.doc.id)), "Q3 figures");
            yield* waitForState(events, "no rescue", (state) => !state.hasUnsentRescue);
          }),
        );
      }),
  );

  it.effect(
    "drops a deck's edits the room refuses when the role goes down, starting over from the room's copy",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const book = gracesDoc(setup, "edit");
        book.kind = "slides";
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            const docSync = yield* DocSync;
            yield* openAsAda(setup, book);
            yield* docSync.docsListed(ada.id, setup.engine, [listedDoc(book)]);
            const window = makeWindow(events);
            yield* waitForState(events, "live", (state) => state.status === "live");
            window.catchUp();
            // Typed, kept here, and not sent yet when the role goes down.
            yield* docSync.applyLocalUpdate(window.sessionId, window.type("Mine"));
            yield* waitForState(events, "unsent", (state) => state.unsentCount === 1);
            const snapshotsBefore = events.filter((event) => event.kind === "snapshot").length;
            setup.room.setRole(book.id, ada.id, "view");

            // Never a conflict to rescue: the edit goes, and the copy starts over.
            yield* waitUntil(
              "a fresh copy, live again as a viewer",
              () =>
                events.filter((event) => event.kind === "snapshot").length > snapshotsBefore &&
                lastState(events)?.status === "live" &&
                lastState(events)?.role === "view",
            );
            const state = lastState(events);
            assert.strictEqual(state?.unsentCount, 0);
            assert.strictEqual(state?.unsentConflict, null);
            assert.isFalse(state?.canEdit);
            assert.deepStrictEqual((yield* cachedDoc(setup, book)).unsent, []);
            window.catchUp();
            assert.strictEqual(window.text(), "");
            assert.strictEqual(docText(setup.room.ydocOf(book.id)), "");
            // The refused edit never went to the room.
            yield* TestClock.adjust(docSendDelayMillis);
            yield* settle;
            assert.strictEqual(docText(setup.room.ydocOf(book.id)), "");
          }),
        );
      }),
  );

  it.effect(
    "keeps a deck's unsent edits for a rescue when access is removed while open, and saves them as a private deck",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const book = gracesDoc(setup, "edit");
        book.kind = "slides";
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            const docSync = yield* DocSync;
            setup.room.noAcks = true;
            yield* openAsAda(setup, book);
            yield* docSync.docsListed(ada.id, setup.engine, [listedDoc(book)]);
            const window = makeWindow(events);
            yield* waitForState(events, "live", (state) => state.status === "live");
            window.catchUp();
            yield* typeInWindow(window, "Speaker notes for Q3");
            yield* waitForState(events, "one unsent edit", (state) => state.unsentCount === 1);
            setup.room.setRole(book.id, ada.id, null);
            yield* waitForState(events, "access ended", (state) => state.status === "access-ended");
            // Kept, never dropped as a lowered role's edits are.
            yield* TestClock.adjust("2 minutes");
            yield* settle;
            assert.include(lastState(events), { hasUnsentRescue: true, unsentCount: 1 });
            assert.strictEqual((yield* cachedDoc(setup, book)).unsent.length, 1);

            setup.room.noAcks = false;
            const saved = yield* docSync.saveUnsentDocCopy(
              ada.id,
              setup.engine,
              book.id,
              "Q4 business review",
            );
            if (saved.status !== "done") throw new Error(saved.message);
            assert.strictEqual(saved.value.doc.kind, "slides");
            assert.strictEqual(saved.value.doc.spaceId, null);
            assert.isFalse(saved.value.doc.isShared);
            assert.isTrue(saved.value.doc.isOwner);
            assert.strictEqual(
              docText(setup.room.ydocOf(saved.value.doc.id)),
              "Speaker notes for Q3",
            );
            yield* waitForState(events, "no rescue", (state) => !state.hasUnsentRescue);
          }),
        );
      }),
  );

  it.effect(
    "keeps a workbook's edits made offline for a rescue when they pass the room's size limit, never dropping them",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const book = gracesDoc(setup, "edit");
        book.kind = "sheets";
        setup.room.hang = true;
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            const docSync = yield* DocSync;
            yield* listInCache(setup, [book]);
            yield* openAsAda(setup, book);
            const window = makeWindow(events);
            window.catchUp();
            // Hours of work offline, past what the room will take.
            yield* typeInWindow(window, "x".repeat(2_000));
            yield* waitForState(events, "one unsent edit", (state) => state.unsentCount === 1);
            setup.room.maxDocBytes = 1_000;
            setup.room.hang = false;
            yield* TestClock.adjust("16 seconds");
            yield* settle;
            yield* TestClock.adjust("3 seconds");
            yield* waitForState(events, "kept to rescue", (state) => state.unsentConflict !== null);
            assert.include(lastState(events), {
              status: "live",
              unsentConflict: "too-large",
              unsentCount: 1,
              sizeLimit: "reached",
              canEdit: false,
            });
            assert.strictEqual((yield* cachedDoc(setup, book)).unsent.length, 1);
            assert.strictEqual(docText(setup.room.ydocOf(book.id)), "");
            window.catchUp();
            assert.strictEqual(window.text().length, 2_000);

            setup.room.maxDocBytes = docMaxEncodedBytes;
            const saved = yield* docSync.saveUnsentDocCopy(ada.id, setup.engine, book.id, "Budget");
            if (saved.status !== "done") throw new Error(saved.message);
            assert.strictEqual(saved.value.doc.kind, "sheets");
            assert.strictEqual(docText(setup.room.ydocOf(saved.value.doc.id)), "x".repeat(2_000));
          }),
        );
      }),
  );

  it.effect(
    "drops only a workbook's online edit the room refuses as too large, keeping what it took",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const book = gracesDoc(setup, "edit");
        book.kind = "sheets";
        // Someone else's figures fill most of what the room takes.
        const theirs = "r".repeat(250);
        setup.room.edit(book.id, (ydoc) => ydoc.getText("t").insert(0, theirs));
        setup.room.maxDocBytes = 320;
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            const docSync = yield* DocSync;
            yield* openAsAda(setup, book);
            yield* docSync.docsListed(ada.id, setup.engine, [listedDoc(book)]);
            const window = makeWindow(events);
            yield* waitForState(events, "live", (state) => state.status === "live");
            window.catchUp();
            yield* typeInWindow(window, "Fits");
            yield* waitForState(events, "taken", (state) => state.unsentCount === 0);
            assert.strictEqual(docText(setup.room.ydocOf(book.id)), `${theirs}Fits`);
            const snapshotsBefore = events.filter((event) => event.kind === "snapshot").length;

            yield* typeInWindow(window, "x".repeat(500));
            yield* waitUntil(
              "the refused edit dropped, the copy the room's again",
              () => events.filter((event) => event.kind === "snapshot").length > snapshotsBefore,
            );
            yield* waitForState(events, "synced again", (state) => state.synced);
            assert.include(lastState(events), {
              status: "live",
              unsentCount: 0,
              unsentConflict: null,
              sizeLimit: "reached",
              canEdit: false,
            });
            assert.deepStrictEqual((yield* cachedDoc(setup, book)).unsent, []);
            yield* waitUntil("the room's copy back in the window", () => {
              window.catchUp();
              return window.text() === `${theirs}Fits`;
            });
            assert.strictEqual(docText(setup.room.ydocOf(book.id)), `${theirs}Fits`);

            // At its limit, no edit is taken, so none is refused and dropped again.
            const snapshotsAfter = events.filter((event) => event.kind === "snapshot").length;
            yield* typeInWindow(window, "y");
            yield* settle;
            assert.strictEqual(lastState(events)?.unsentCount, 0);
            assert.strictEqual(docText(setup.room.ydocOf(book.id)), `${theirs}Fits`);
            assert.isAtLeast(
              events.filter((event) => event.kind === "snapshot").length,
              snapshotsAfter,
            );
          }),
        );
      }),
  );

  it.effect(
    "keeps a workbook's unsent edits when this app is out of date for it, never dropping them",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const book = gracesDoc(setup, "edit");
        book.kind = "sheets";
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            const docSync = yield* DocSync;
            setup.room.noAcks = true;
            yield* openAsAda(setup, book);
            yield* docSync.docsListed(ada.id, setup.engine, [listedDoc(book)]);
            const window = makeWindow(events);
            yield* waitForState(events, "live", (state) => state.status === "live");
            window.catchUp();
            yield* typeInWindow(window, "Mine");
            yield* waitForState(events, "unsent", (state) => state.unsentCount === 1);
            const snapshotsBefore = events.filter((event) => event.kind === "snapshot").length;
            // Someone on a newer Zeke saved the workbook in a newer format.
            book.formatVersion = 99;
            setup.room.setRole(book.id, ada.id, "edit");
            yield* waitForState(events, "newer format", (state) => state.unsupportedFormat);
            yield* settle;
            assert.include(lastState(events), {
              unsentConflict: "read-only",
              unsentCount: 1,
              canEdit: false,
            });
            assert.strictEqual(
              events.filter((event) => event.kind === "snapshot").length,
              snapshotsBefore,
            );
            assert.strictEqual((yield* cachedDoc(setup, book)).unsent.length, 1);
          }),
        );
      }),
  );

  it.effect(
    "drops a lowered role's workbook edits whole before access removed in the same moment is heard",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const book = gracesDoc(setup, "edit");
        book.kind = "sheets";
        let removing = false;
        yield* run(
          setup,
          (events) =>
            Effect.gen(function* () {
              const docSync = yield* DocSync;
              setup.room.noAcks = true;
              yield* openAsAda(setup, book);
              yield* docSync.docsListed(ada.id, setup.engine, [listedDoc(book)]);
              const window = makeWindow(events);
              yield* waitForState(events, "live", (state) => state.status === "live");
              window.catchUp();
              yield* typeInWindow(window, "Mine");
              yield* waitForState(events, "unsent", (state) => state.unsentCount === 1);
              removing = true;
              setup.room.setRole(book.id, ada.id, "view");
              yield* waitForState(
                events,
                "access ended",
                (state) => state.status === "access-ended",
              );
              yield* TestClock.adjust("2 minutes");
              yield* settle;
              // Never half dropped: no copy started over after access ended,
              // and nothing left in the cache to say otherwise.
              const ended = events.findIndex(
                (event) =>
                  (event.kind === "state" || event.kind === "snapshot") &&
                  event.state.status === "access-ended",
              );
              assert.isFalse(events.slice(ended).some((event) => event.kind === "snapshot"));
              assert.include(lastState(events), { hasUnsentRescue: false, unsentCount: 0 });
              assert.deepStrictEqual(yield* cachedDoc(setup, book), {
                snapshot: undefined,
                unsent: [],
              });
            }),
          {
            // Access is removed while the lowered role's step is still under way.
            onEvent: (event) =>
              Effect.sync(() => {
                if (removing && event.kind === "state" && event.state.role === "view") {
                  removing = false;
                  setup.room.setRole(book.id, ada.id, null);
                }
              }),
          },
        );
      }),
  );

  it.effect("discards a workbook's rescue once access is removed, leaving it gone", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const book = gracesDoc(setup, "edit");
      book.kind = "sheets";
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          const docSync = yield* DocSync;
          setup.room.noAcks = true;
          yield* openAsAda(setup, book);
          yield* docSync.docsListed(ada.id, setup.engine, [listedDoc(book)]);
          const window = makeWindow(events);
          yield* waitForState(events, "live", (state) => state.status === "live");
          window.catchUp();
          yield* typeInWindow(window, "Q3");
          yield* waitForState(events, "one unsent edit", (state) => state.unsentCount === 1);
          setup.room.setRole(book.id, ada.id, null);
          yield* waitForState(events, "rescue", (state) => state.hasUnsentRescue);
          yield* docSync.discardUnsentDocUpdates(ada.id, setup.engine, book.id);
          yield* waitForState(events, "no rescue", (state) => !state.hasUnsentRescue);
          assert.include(lastState(events), { status: "access-ended", unsentCount: 0 });
          assert.deepStrictEqual(yield* cachedDoc(setup, book), {
            snapshot: undefined,
            unsent: [],
          });
        }),
      );
    }),
  );

  it.effect("forgets the doc when access ends (4001) with nothing unsent", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const plan = gracesDoc(setup, "edit");
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          yield* openAsAda(setup, plan);
          yield* waitForState(events, "synced", (state) => state.synced);
          const sockets = setup.room.sockets.length;
          setup.room.setRole(plan.id, ada.id, null);
          yield* waitForState(events, "access ended", (state) => state.status === "access-ended");
          assert.isFalse(lastState(events)?.hasUnsentRescue);
          assert.isFalse(lastState(events)?.canEdit);
          assert.deepStrictEqual(yield* cachedDoc(setup, plan), {
            snapshot: undefined,
            unsent: [],
          });
          // Nothing reconnects.
          yield* TestClock.adjust("2 minutes");
          yield* settle;
          assert.strictEqual(setup.room.sockets.length, sockets);
        }),
      );
    }),
  );

  it.effect(
    "keeps a rescue when the doc is deleted (4004) with unsent edits, and saves it as a copy",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        setup.room.edit(setup.notes.id, (ydoc) => ydoc.getText("t").insert(0, "Base "));
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            setup.room.noAcks = true;
            yield* openAsAda(setup, setup.notes);
            const window = makeWindow(events);
            yield* waitForState(events, "synced", (state) => state.synced);
            window.catchUp();
            yield* typeInWindow(window, "unsaved");
            setup.room.deleteDoc(setup.notes.id);
            yield* waitForState(events, "deleted", (state) => state.status === "deleted");
            assert.isTrue(lastState(events)?.hasUnsentRescue);
            assert.strictEqual((yield* cachedDoc(setup, setup.notes)).unsent.length, 1);

            setup.room.noAcks = false;
            const saved = yield* (yield* DocSync).saveUnsentDocCopy(
              ada.id,
              setup.engine,
              setup.notes.id,
              "Notes",
            );
            if (saved.status !== "done") throw new Error(saved.message);
            assert.strictEqual(saved.value.doc.title, "Notes (copy)");
            assert.isFalse(saved.value.doc.isShared);
            assert.strictEqual(docText(setup.room.ydocOf(saved.value.doc.id)), "Base unsaved");
            assert.deepStrictEqual(yield* cachedDoc(setup, setup.notes), {
              snapshot: undefined,
              unsent: [],
            });
            yield* waitForState(events, "no rescue", (state) => !state.hasUnsentRescue);
          }),
        );
      }),
  );

  it.effect(
    "ends access with a rescue when the check says the doc is gone, after a restart too",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        setup.room.hang = true;
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            yield* listInCache(setup, [setup.notes]);
            yield* openAsAda(setup, setup.notes);
            const window = makeWindow(events);
            window.catchUp();
            yield* typeInWindow(window, "Kept");
            yield* waitForState(events, "one unsent edit", (state) => state.unsentCount === 1);
          }),
        );
        // Deleted elsewhere meanwhile; the next open learns it from the check.
        setup.notes.deleted = true;
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            yield* openAsAda(setup, setup.notes);
            yield* TestClock.adjust("16 seconds");
            yield* waitForState(events, "access ended", (state) => state.status === "access-ended");
            assert.isTrue(lastState(events)?.hasUnsentRescue);
            // Discard forgets it.
            yield* (yield* DocSync).discardUnsentDocUpdates(ada.id, setup.engine, setup.notes.id);
            assert.deepStrictEqual(yield* cachedDoc(setup, setup.notes), {
              snapshot: undefined,
              unsent: [],
            });
            yield* waitForState(events, "no rescue", (state) => !state.hasUnsentRescue);
          }),
        );
      }),
  );

  it.effect("saves a workbook's unsent edits as a workbook once it has left the docs list", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const book = setup.routes.addDoc(setup.engine, ada, "Budget");
      book.kind = "sheets";
      setup.room.hang = true;
      let unsent: Uint8Array = new Uint8Array(0);
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          yield* listInCache(setup, [setup.notes, book]);
          const opened = yield* openAsAda(setup, book);
          const window = makeWindow(events);
          window.catchUp();
          yield* typeInWindow(window, "Q3 figures");
          yield* waitForState(events, "one unsent edit", (state) => state.unsentCount === 1);
          yield* (yield* DocSync).closeDoc(opened.sessionId);
          const kept = yield* cachedDoc(setup, book);
          unsent = Y.mergeUpdates([
            ...(kept.snapshot === undefined ? [] : [kept.snapshot]),
            ...kept.unsent.map((each) => each.update),
          ]);
        }),
      );
      // Deleted elsewhere: the next list no longer has it.
      book.deleted = true;
      setup.room.hang = false;
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* listInCache(setup, [setup.notes]);
          const saved = yield* (yield* DocSync).saveUnsentDocCopy(
            ada.id,
            setup.engine,
            book.id,
            "Budget",
          );
          if (saved.status !== "done") throw new Error(saved.message);
          assert.strictEqual(saved.value.doc.kind, "sheets");
          assert.strictEqual(
            setup.routes.docs.find((doc) => doc.id === saved.value.doc.id)?.kind,
            "sheets",
          );
          // The copy holds exactly the workbook's unsent state.
          const copy = setup.room.ydocOf(saved.value.doc.id);
          const expected = new Y.Doc();
          Y.applyUpdate(expected, unsent);
          assert.deepStrictEqual(Y.encodeStateVector(copy), Y.encodeStateVector(expected));
          assert.strictEqual(docText(copy), "Q3 figures");
        }),
      );
    }),
  );

  it.effect("gives a doc opened before it was listed the listed kind, open or closed", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const book = setup.routes.addDoc(setup.engine, ada, "Budget");
      book.kind = "sheets";
      setup.room.noAcks = true;
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          const docSync = yield* DocSync;
          const cache = yield* Cache;
          const kindOf = (doc: FakeDoc) => cache.unsentDocKind(ada.id, setup.engine, doc.id);
          // No list yet (a restart before it loaded): the open doc's kind is a guess.
          const opened = yield* openAsAda(setup, book);
          const window = makeWindow(events);
          window.catchUp();
          yield* waitForState(events, "editable", (state) => state.canEdit);
          yield* typeInWindow(window, "Q3");
          yield* waitForState(events, "one unsent edit", (state) => state.unsentCount === 1);
          assert.strictEqual(yield* kindOf(book), "doc");
          yield* docSync.docsListed(ada.id, setup.engine, [listedDoc(book)]);
          assert.strictEqual(yield* kindOf(book), "sheets");
          // A format a workbook has: still editable under its listed kind.
          assert.isTrue(lastState(events)?.canEdit);
          // Edits after it are kept under the listed kind too.
          yield* typeInWindow(window, " figures");
          yield* waitForState(events, "two unsent edits", (state) => state.unsentCount === 2);
          assert.strictEqual(yield* kindOf(book), "sheets");

          // A closed doc's unsent edits take the listed kind as well.
          yield* docSync.closeDoc(opened.sessionId);
          yield* docSync.docsListed(ada.id, setup.engine, [{ ...listedDoc(book), kind: "doc" }]);
          assert.strictEqual(yield* kindOf(book), "doc");
        }),
      );
    }),
  );

  it.effect("judges an open doc's format under the kind its list names", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const book = setup.routes.addDoc(setup.engine, ada, "Budget");
      book.kind = "sheets";
      // A format a prose doc has, newer than any a workbook has.
      book.formatVersion = docFormatVersion;
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          // Opened unlisted, as a prose doc: editable.
          yield* openAsAda(setup, book);
          yield* waitForState(events, "editable", (state) => state.canEdit);
          yield* (yield* DocSync).docsListed(ada.id, setup.engine, [listedDoc(book)]);
          const state = lastState(events);
          assert.isTrue(state?.unsupportedFormat);
          assert.isFalse(state?.canEdit);
        }),
      );
    }),
  );

  it.effect("opens a doc of a newer format read-only", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.notes.formatVersion = docFormatVersion + 1;
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          yield* openAsAda(setup, setup.notes);
          const window = makeWindow(events);
          yield* waitForState(events, "live", (state) => state.status === "live");
          window.catchUp();
          const state = lastState(events);
          assert.isTrue(state?.unsupportedFormat);
          assert.isFalse(state?.canEdit);
          const snapshots = events.filter((event) => event.kind === "snapshot").length;
          yield* typeInWindow(window, "Refused");
          assert.strictEqual(lastState(events)?.unsentCount, 0);
          assert.deepStrictEqual(updatesOn(setup.room.openSockets(setup.notes.id)[0]), []);
          // The window already shows the refused edit: it gets main's copy back.
          assert.strictEqual(
            events.filter((event) => event.kind === "snapshot").length,
            snapshots + 1,
          );
          assert.strictEqual(window.text(), "Refused");
          window.catchUp();
          assert.strictEqual(window.text(), "");
        }),
      );
    }),
  );

  it.effect("says whether the room has every edit made so far, sending them at once", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          const docSync = yield* DocSync;
          const flush = docSync.flushPending(ada.id, setup.engine, setup.notes.id);
          assert.isTrue(yield* flush);
          const { sessionId } = yield* openAsAda(setup, setup.notes);
          yield* waitForState(events, "live and synced", (state) => state.synced);
          assert.isTrue(yield* flush);
          const window = makeWindow(events);
          window.catchUp();

          // Still queued as Undo is pressed; the clock never moves.
          yield* docSync.applyLocalUpdate(sessionId, window.type("Mine"));
          const flushed = yield* Effect.forkChild(flush);
          yield* settle;
          yield* TestClock.adjust("50 millis");
          assert.isTrue(yield* Fiber.join(flushed));
          assert.strictEqual(docText(setup.room.ydocOf(setup.notes.id)), "Mine");

          setup.room.noAcks = true;
          yield* docSync.applyLocalUpdate(sessionId, window.type(" too"));
          const unanswered = yield* Effect.forkChild(flush);
          yield* settle;
          yield* TestClock.adjust("6 seconds");
          assert.isFalse(yield* Fiber.join(unanswered));

          // Closed, they still wait on this computer.
          yield* docSync.closeDoc(sessionId);
          assert.isFalse(yield* flush);
        }),
      );
    }),
  );

  it.effect("keeps an edit the window sent just before closing the doc", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.room.hang = true;
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          yield* listInCache(setup, [setup.notes]);
          const docSync = yield* DocSync;
          // A quit holds for a save while a doc is open or a step that may write one is under way (`quitAfterSaving.ts`).
          assert.isFalse(yield* docSync.needsSaveAtQuit);
          const opened = yield* openAsAda(setup, setup.notes);
          assert.isTrue(yield* docSync.needsSaveAtQuit);
          const window = makeWindow(events);
          window.catchUp();
          // Fire and forget, as the preload's `send` does, then close at once.
          yield* docSync.applyLocalUpdate(opened.sessionId, window.type("Last words"));
          yield* docSync.closeDoc(opened.sessionId);
          assert.isFalse(yield* docSync.needsSaveAtQuit);
          const kept = yield* cachedDoc(setup, setup.notes);
          assert.strictEqual(kept.unsent.length, 1);
          assert.strictEqual(textOf(kept.snapshot ?? new Uint8Array(0)), "Last words");
        }),
      );
    }),
  );

  it.effect("holds a quit while a close still writes the doc it no longer names", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      // What a quit would see as the close reports the doc closed: by then
      // the close has let go of `current`, but its step is still under way.
      let probe: Effect.Effect<boolean> | undefined;
      const seenDuringClose: Array<boolean> = [];
      yield* run(
        setup,
        () =>
          Effect.gen(function* () {
            const docSync = yield* DocSync;
            const opened = yield* openAsAda(setup, setup.notes);
            probe = docSync.needsSaveAtQuit;
            yield* docSync.closeDoc(opened.sessionId);
            probe = undefined;
            assert.isNotEmpty(seenDuringClose);
            assert.isTrue(seenDuringClose.every(Boolean));
            assert.isFalse(yield* docSync.needsSaveAtQuit);
          }),
        {
          onEvent: (event) =>
            probe === undefined || event.kind !== "state"
              ? Effect.void
              : Effect.map(probe, (needed) => {
                  seenDuringClose.push(needed);
                }),
        },
      );
    }),
  );

  it.effect("drops an edit that is not a Yjs update", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          const opened = yield* openAsAda(setup, setup.notes);
          yield* waitForState(events, "live", (state) => state.status === "live");
          const docSync = yield* DocSync;
          yield* docSync.applyLocalUpdate(opened.sessionId, Uint8Array.from([255, 1, 2, 3]));
          yield* docSync.applyLocalUpdate(opened.sessionId, new Uint8Array(0));
          yield* settle;
          yield* TestClock.adjust(docSendDelayMillis);
          yield* settle;
          assert.strictEqual(lastState(events)?.unsentCount, 0);
          assert.deepStrictEqual((yield* cachedDoc(setup, setup.notes)).unsent, []);
        }),
      );
    }),
  );

  it.effect(
    "gives the window main's copy back when an edit is too large to save, and takes the next",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            yield* openAsAda(setup, setup.notes);
            const window = makeWindow(events);
            yield* waitForState(events, "live", (state) => state.status === "live");
            window.catchUp();
            yield* typeInWindow(window, "Kept");
            yield* waitForState(events, "acknowledged", (state) => state.unsentCount === 0);

            const snapshots = events.filter((event) => event.kind === "snapshot").length;
            yield* typeInWindow(window, "x".repeat(docMaxUpdateBytes + 1));
            assert.strictEqual(
              events.filter((event) => event.kind === "snapshot").length,
              snapshots + 1,
            );
            const refused = lastState(events);
            assert.strictEqual(refused?.problem, docNotices.editTooLarge);
            assert.isTrue(refused?.canEdit);
            assert.strictEqual(refused?.unsentCount, 0);
            assert.deepStrictEqual((yield* cachedDoc(setup, setup.notes)).unsent, []);
            window.catchUp();
            assert.strictEqual(window.text(), "Kept");
            assert.strictEqual(docText(setup.room.ydocOf(setup.notes.id)), "Kept");

            // The next edit, made on main's copy, is taken and clears the notice.
            yield* typeInWindow(window, " more");
            yield* waitForState(
              events,
              "acknowledged",
              (state) => state.unsentCount === 0 && state.problem === null,
            );
            assert.strictEqual(docText(setup.room.ydocOf(setup.notes.id)), "Kept more");
          }),
        );
      }),
  );

  it.effect("drops the edits queued behind an edit too large to save, made on the same copy", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          const docSync = yield* DocSync;
          yield* openAsAda(setup, setup.notes);
          const window = makeWindow(events);
          yield* waitForState(events, "live", (state) => state.status === "live");
          window.catchUp();
          yield* typeInWindow(window, "Kept");
          yield* waitForState(events, "acknowledged", (state) => state.unsentCount === 0);
          const socket = setup.room.openSockets(setup.notes.id)[0];
          const sent = updatesOn(socket).length;

          // A paste too large to save, and typing right behind it, before main answers.
          yield* docSync.applyLocalUpdate(
            window.sessionId,
            window.type("x".repeat(docMaxUpdateBytes + 1)),
          );
          yield* docSync.applyLocalUpdate(window.sessionId, window.type(" after"));
          yield* settle;
          yield* TestClock.adjust(docSendDelayMillis);
          yield* settle;

          assert.strictEqual(lastState(events)?.problem, docNotices.editTooLarge);
          assert.strictEqual(lastState(events)?.unsentCount, 0);
          assert.deepStrictEqual((yield* cachedDoc(setup, setup.notes)).unsent, []);
          assert.strictEqual(updatesOn(socket).length, sent);
          window.catchUp();
          assert.strictEqual(window.text(), "Kept");
        }),
      );
    }),
  );

  it.effect(
    "reconnects once its account is confirmed again when a reconnect came while it was checked",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            const accounts = yield* Accounts;
            yield* openAsAda(setup, setup.notes);
            const window = makeWindow(events);
            yield* waitForState(events, "live", (state) => state.status === "live");
            window.catchUp();
            // Ada's account is `checking`, its token still held, when the connection drops.
            const held = holdRequests(setup.world, "/api/me");
            const checking = yield* Effect.forkChild(accounts.checkAccounts);
            yield* waitForView((view) => view.accounts[0]?.status === "checking");
            const sockets = setup.room.sockets.length;
            setup.room.closeAll(setup.notes.id, 1006);
            yield* waitForState(events, "offline", (state) => state.status === "offline");
            // The pause passes; the next try finds no confirmed session and stops.
            yield* TestClock.adjust("1 minute");
            yield* settle;
            assert.strictEqual(setup.room.sockets.length, sockets);
            const waiting = lastState(events);
            assert.strictEqual(waiting?.status, "offline");
            assert.isNull(waiting?.problem);
            yield* typeInWindow(window, "Typed meanwhile");
            yield* waitForState(events, "one unsent edit", (state) => state.unsentCount === 1);

            // Confirmed again: the doc reconnects and sends what was typed.
            held.release();
            yield* Fiber.join(checking);
            yield* waitForView((view) => view.accounts[0]?.status === "signed-in");
            yield* waitForState(
              events,
              "reconnected and acknowledged",
              (state) => state.status === "live" && state.unsentCount === 0,
            );
            assert.strictEqual(docText(setup.room.ydocOf(setup.notes.id)), "Typed meanwhile");
            assert.lengthOf(setup.room.openSockets(setup.notes.id), 1);
          }),
        );
      }),
  );

  it.effect(
    "reconnects, and clears its sign-in notice, when its session ended but the account is confirmed",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            yield* openAsAda(setup, setup.notes);
            yield* waitForState(events, "live", (state) => state.status === "live");
            const refusal = refuseDocChecks(setup, setup.notes);
            setup.room.closeAll(setup.notes.id, docSyncCloseCodes.checkAgain);
            yield* waitForState(
              events,
              "asked to sign in again",
              (state) => state.status === "offline" && state.problem === docNotices.sessionEnded,
            );
            refusal.stop();
            // `/api/me` confirms Ada's token; after the pause, the doc reconnects.
            yield* settle;
            yield* TestClock.adjust("2 seconds");
            yield* waitForState(events, "live again", (state) => state.status === "live");
            assert.isNull(lastState(events)?.problem);
            assert.lengthOf(setup.room.openSockets(setup.notes.id), 1);
          }),
        );
      }),
  );

  it.effect("pauses longer each time its session ends while its account is confirmed", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          yield* openAsAda(setup, setup.notes);
          yield* waitForState(events, "live", (state) => state.status === "live");
          refuseDocChecks(setup, setup.notes);
          const before = setup.room.sockets.length;
          const opened = () => setup.room.sockets.length - before;

          // The first time: a pause of a second (half way between half and one and a half).
          setup.room.closeAll(setup.notes.id, docSyncCloseCodes.checkAgain);
          yield* waitForState(events, "offline", (state) => state.status === "offline");
          yield* settle;
          assert.strictEqual(opened(), 0);
          yield* TestClock.adjust(999);
          yield* settle;
          assert.strictEqual(opened(), 0);
          yield* TestClock.adjust(1);
          yield* waitForState(events, "live again", (state) => state.status === "live");
          assert.strictEqual(opened(), 1);

          // Again soon after: two seconds.
          setup.room.closeAll(setup.notes.id, docSyncCloseCodes.checkAgain);
          yield* waitForState(events, "offline", (state) => state.status === "offline");
          yield* settle;
          yield* TestClock.adjust(1999);
          yield* settle;
          assert.strictEqual(opened(), 1);
          yield* TestClock.adjust(1);
          yield* waitForState(events, "live again", (state) => state.status === "live");
          assert.strictEqual(opened(), 2);
        }),
      );
    }),
  );

  it.effect("pings, reconnects after a silent heartbeat, and checks regularly", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          yield* openAsAda(setup, setup.notes);
          yield* waitForState(events, "live", (state) => state.status === "live");
          const first = setup.room.openSockets(setup.notes.id)[0];
          yield* TestClock.adjust("31 seconds");
          yield* settle;
          assert.include(first?.received ?? [], "ping");
          assert.strictEqual(setup.room.openSockets(setup.notes.id).length, 1);

          // The regular check, well inside the room's deadline.
          const checks = () =>
            setup.world.server.requests.filter(
              (request) => request.path === docLiveCheckPath(setup.engine, setup.notes.id),
            ).length;
          yield* TestClock.adjust("3 minutes");
          yield* settle;
          assert.isAbove(checks(), 0);

          // A heartbeat that goes unanswered: lost, then a new socket.
          setup.room.silent = true;
          yield* TestClock.adjust("41 seconds");
          yield* settle;
          yield* waitUntil("the first socket dropped", () => first?.closedByApp === true);
          setup.room.silent = false;
          yield* TestClock.adjust("3 seconds");
          yield* waitUntil(
            "a new socket",
            () => setup.room.openSockets(setup.notes.id).length === 1,
          );
          assert.notStrictEqual(setup.room.openSockets(setup.notes.id)[0], first);
        }),
      );
    }),
  );

  it.effect("checks, then reconnects at once, when the room asks to check again (4002)", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          yield* openAsAda(setup, setup.notes);
          yield* waitForState(events, "live", (state) => state.status === "live");
          setup.room.closeAll(setup.notes.id, docSyncCloseCodes.checkAgain);
          yield* waitUntil("reopened", () => setup.room.openSockets(setup.notes.id).length === 1);
          assert.strictEqual(setup.room.sockets.length, 2);
          assert.isTrue(
            setup.world.server.requests.some(
              (request) => request.path === docLiveCheckPath(setup.engine, setup.notes.id),
            ),
          );
        }),
      );
    }),
  );

  it.effect("two quick opens leave one connection, the first closed cleanly", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const plan = gracesDoc(setup, "edit");
      yield* run(
        setup,
        (events) =>
          Effect.gen(function* () {
            const docSync = yield* DocSync;
            const [first, second] = yield* Effect.all(
              [
                docSync.openDoc(ada.id, setup.engine, setup.notes.id),
                docSync.openDoc(ada.id, setup.engine, plan.id),
              ],
              { concurrency: "unbounded" },
            );
            if (first.status !== "opened" || second.status !== "opened") {
              throw new Error("Not opened");
            }
            yield* waitForState(events, "live", (state) => state.status === "live");
            yield* TestClock.adjust("16 seconds");
            yield* settle;
            const open = setup.room.openSockets();
            assert.strictEqual(open.length, 1);
            assert.strictEqual(open[0]?.docId, plan.id);
            assert.isTrue(
              events.some(
                (event) =>
                  event.kind === "state" &&
                  event.state.sessionId === first.sessionId &&
                  event.state.status === "closed",
              ),
            );
          }),
        { yieldOnSnapshot: true },
      );
    }),
  );

  it.effect("refuses to save a copy while the person can still edit the doc", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          setup.room.noAcks = true;
          yield* openAsAda(setup, setup.notes);
          const window = makeWindow(events);
          yield* waitForState(events, "live", (state) => state.status === "live");
          window.catchUp();
          yield* typeInWindow(window, "Mine");
          yield* waitForState(events, "unsent", (state) => state.unsentCount === 1);
          const requests = setup.world.server.requests.length;
          const saved = yield* (yield* DocSync).saveUnsentDocCopy(
            ada.id,
            setup.engine,
            setup.notes.id,
            "Notes",
          );
          assert.deepStrictEqual(saved, { status: "error", message: docNotices.stillEditable });
          // Nothing was created, and the edit is still on its way.
          assert.strictEqual(setup.world.server.requests.length, requests);
          assert.strictEqual((yield* cachedDoc(setup, setup.notes)).unsent.length, 1);
        }),
      );
    }),
  );

  it.effect("a saved copy takes out only the edits it saved, never one written later", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          setup.room.noAcks = true;
          const opened = yield* openAsAda(setup, setup.notes);
          const window = makeWindow(events);
          yield* waitForState(events, "live", (state) => state.status === "live");
          window.catchUp();
          yield* typeInWindow(window, "Saved");
          yield* waitForState(events, "unsent", (state) => state.unsentCount === 1);
          const docSync = yield* DocSync;
          yield* docSync.closeDoc(opened.sessionId);
          const before = (yield* cachedDoc(setup, setup.notes)).unsent;
          assert.strictEqual(before.length, 1);

          // The copy's upload waits for its `Ack`.
          const saving = yield* Effect.forkChild(
            docSync.saveUnsentDocCopy(ada.id, setup.engine, setup.notes.id, "Notes"),
          );
          yield* waitUntil("the copy uploaded", () =>
            setup.room.sockets.some(
              (socket) =>
                socket.docId !== setup.notes.id &&
                socket.received.some((each) => typeof each !== "string" && each.kind === "Update"),
            ),
          );
          // Meanwhile another edit of the doc is written.
          const later = yield* (yield* Cache).appendUnsentDocUpdate(
            ada.id,
            setup.engine,
            setup.notes.id,
            window.type(" later"),
            "doc",
          );
          const upload = setup.room.sockets.find((socket) => socket.docId !== setup.notes.id);
          upload?.send({ kind: "Ack", clientSeq: 1 });
          const saved = yield* Fiber.join(saving);
          if (saved.status !== "done") throw new Error(saved.message);
          assert.strictEqual(docText(setup.room.ydocOf(saved.value.doc.id)), "Saved");
          const after = yield* cachedDoc(setup, setup.notes);
          assert.deepStrictEqual(
            after.unsent.map((each) => each.seq),
            [later],
          );
          assert.isDefined(after.snapshot);
        }),
      );
    }),
  );

  it.effect("closes the open doc when its account signs out", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          yield* openAsAda(setup, setup.notes);
          yield* waitForState(events, "live", (state) => state.status === "live");
          yield* (yield* Accounts).signOut(ada.id);
          yield* waitForState(events, "closed", (state) => state.status === "closed");
          yield* waitUntil("its socket closed", () => setup.room.openSockets().length === 0);
        }),
      );
    }),
  );
  it.effect(
    "keeps the open doc while its account is checked again, and closes it once the token goes",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            const accounts = yield* Accounts;
            yield* openAsAda(setup, setup.notes);
            yield* waitForState(events, "live", (state) => state.status === "live");
            // Another account's 401 makes `Accounts` check every account: Ada's is `checking`, its token still held.
            const held = holdRequests(setup.world, "/api/me");
            const checking = yield* Effect.forkChild(accounts.checkAccounts);
            yield* waitForView((view) => view.accounts[0]?.status === "checking");
            yield* settle;
            assert.notStrictEqual(lastState(events)?.status, "closed");
            assert.lengthOf(setup.room.openSockets(), 1);
            held.release();
            yield* Fiber.join(checking);
            yield* waitForView((view) => view.accounts[0]?.status === "signed-in");
            assert.notStrictEqual(lastState(events)?.status, "closed");
            // Now the server refuses the token: `Accounts` drops it, and the doc closes.
            setup.world.server.sessions.delete(setup.token);
            yield* accounts.checkAccounts;
            yield* waitForState(events, "closed", (state) => state.status === "closed");
            yield* waitUntil("its socket closed", () => setup.room.openSockets().length === 0);
          }),
        );
      }),
  );

  it.effect(
    "coalesces queued local edits into one unsent row and preserves editTooLarge after a valid prefix",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        yield* run(setup, (events) =>
          Effect.gen(function* () {
            const docSync = yield* DocSync;
            yield* openAsAda(setup, setup.notes);
            const window = makeWindow(events);
            yield* waitForState(events, "live", (state) => state.status === "live");
            window.catchUp();

            // Queue two valid edits followed immediately by an oversized edit in the same burst.
            yield* docSync.applyLocalUpdate(window.sessionId, window.type("Saved "));
            yield* docSync.applyLocalUpdate(window.sessionId, window.type("prefix"));
            yield* docSync.applyLocalUpdate(
              window.sessionId,
              window.type("x".repeat(docMaxUpdateBytes + 1)),
            );
            yield* docSync.applyLocalUpdate(window.sessionId, window.type(" dropped suffix"));
            yield* settle;
            assert.strictEqual(lastState(events)?.problem, docNotices.editTooLarge);
            const persisted = yield* cachedDoc(setup, setup.notes);
            assert.lengthOf(persisted.unsent, 1);
            assert.strictEqual(textOf(persisted.unsent[0]!.update), "Saved prefix");
            window.catchUp();
            assert.strictEqual(window.text(), "Saved prefix");

            yield* TestClock.adjust(docSendDelayMillis);
            yield* settle;
            yield* waitForState(events, "acknowledged", (state) => state.unsentCount === 0);
            assert.strictEqual(docText(setup.room.ydocOf(setup.notes.id)), "Saved prefix");
          }),
        );
      }),
  );
});

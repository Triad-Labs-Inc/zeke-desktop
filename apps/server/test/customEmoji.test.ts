import { assert, describe, it } from "@effect/vitest";
import {
  ageCustomEmojiForTests,
  customEmojiRowsForTests,
  fillCustomEmojiForTests,
} from "@zeke/db/testing";
import {
  ChannelList,
  channelMessagesPath,
  CustomEmojiAdded,
  CustomEmojiImageRefused,
  customEmojiImagePath,
  CustomEmojiLimitReached,
  CustomEmojiList,
  CustomEmojiNameTaken,
  CustomEmojiNotFound,
  CustomEmojiRemoved,
  InvalidWorkspaceRequest,
  MessageReactionChanged,
  messageReactionPath,
  MessageSent,
  maxCustomEmoji,
  TooManyReactions,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
  workspaceEmojiAddPath,
  workspaceEmojiItemPath,
  workspaceEmojiPath,
  WorkspaceNotFound,
} from "@zeke/shared";
import { isShownEmoji, maxReactionsPerMessage } from "@zeke/shared/reactionEmoji";
import { Effect } from "effect";
import { authFromBetterAuth } from "../src/betterAuth.ts";
import { CustomEmoji } from "../src/CustomEmoji.ts";
import { customEmojiKey, FileStore } from "../src/FileStore.ts";
import { gifOf, pngOf, svgBytes, webpOf } from "./emojiImages.ts";
import { makeMemoryFileStore } from "./memoryFileStore.ts";
import { makeTestFetch, type TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonHeaders,
  jsonRequest,
  onDatabase,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * A workspace's own custom emoji through the routes, against the real local
 * Postgres with real Better Auth sessions and an in-memory store in place
 * of R2. The team: Ada owns it, Grace is an admin, Linus a member, Mary a
 * guest, and Eve is outside it.
 */

type Fetch = (path: string, init?: RequestInit) => Effect.Effect<Response>;

const octet = (token: string) => ({ ...bearer(token), "content-type": "application/octet-stream" });

/** `POST …/emoji?name=` as `session`: the raw response. */
const addRaw = (
  fetch: Fetch,
  team: Team,
  session: TestSession,
  name: string,
  bytes: Uint8Array,
  headers = octet(session.token),
) =>
  fetch(workspaceEmojiAddPath(team.workspaceId, name), {
    method: "POST",
    headers,
    body: new Blob([bytes.slice()]),
  });

const add = (fetch: Fetch, team: Team, session: TestSession, name: string, bytes = pngOf(64, 64)) =>
  Effect.flatMap(addRaw(fetch, team, session, name, bytes), (response) =>
    expectJson(response, 200, CustomEmojiAdded),
  );

const list = (fetch: Fetch, team: Team, session: TestSession) =>
  Effect.flatMap(
    fetch(workspaceEmojiPath(team.workspaceId), { headers: bearer(session.token) }),
    (response) => expectJson(response, 200, CustomEmojiList),
  );

const removeRaw = (fetch: Fetch, team: Team, session: TestSession, emojiId: string) =>
  fetch(workspaceEmojiItemPath(team.workspaceId, emojiId), {
    method: "DELETE",
    headers: jsonHeaders(session.token),
  });

const image = (fetch: Fetch, team: Team, session: TestSession, emojiId: string) =>
  fetch(customEmojiImagePath(team.workspaceId, emojiId), { headers: bearer(session.token) });

const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.linus.token),
    });
    return (yield* expectJson(response, 200, ChannelList)).channels[0]?.id ?? "";
  });

const send = (team: Team, session: TestSession, channelId: string, text: string) =>
  Effect.flatMap(
    team.fetch(
      channelMessagesPath(team.workspaceId, channelId),
      jsonRequest("POST", session.token, { clientMessageId: crypto.randomUUID(), text }),
    ),
    (response) => expectJson(response, 200, MessageSent),
  );

const reactRaw = (
  team: Team,
  session: TestSession,
  channelId: string,
  messageId: string,
  emoji: string,
  on = true,
) =>
  team.fetch(messageReactionPath(team.workspaceId, channelId, messageId, emoji), {
    method: on ? "PUT" : "DELETE",
    headers: jsonHeaders(session.token),
  });

describe("custom emoji", () => {
  it.live(
    "everyone but guests adds one; everyone lists it and reads its image, kept for a year",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const fetch = team.fetch;
          team.recordedRooms.told.splice(0);
          const fern = yield* add(fetch, team, team.linus, "fern", pngOf(48, 32));
          assert.deepInclude(fern.emoji, {
            name: "fern",
            aliases: [],
            animated: false,
            width: 48,
            height: 32,
            source: "zeke",
            addedBy: { userId: team.linus.user.id, name: "Linus" },
            canRemove: true,
          });
          const party = yield* add(fetch, team, team.ada, "party", gifOf(32, 32, 2));
          assert.isTrue(party.emoji.animated);
          // A change tells the room, quietly.
          assert.deepStrictEqual(
            team.recordedRooms.told.map((entry) => entry.command),
            [{ kind: "CustomEmojiChanged" }, { kind: "CustomEmojiChanged" }],
          );

          const seenByMary = yield* list(fetch, team, team.mary);
          assert.deepStrictEqual(
            seenByMary.emoji.map((emoji) => emoji.name),
            ["party", "fern"],
          );
          assert.isFalse(seenByMary.canAdd);
          assert.isFalse(seenByMary.canImport);
          assert.strictEqual(seenByMary.limit, maxCustomEmoji);
          assert.isTrue(seenByMary.emoji.every((emoji) => !emoji.canRemove));
          // A guest sees the emoji, never who of the workspace added them.
          assert.isTrue(seenByMary.emoji.every((emoji) => emoji.addedBy === null));
          const seenByGrace = yield* list(fetch, team, team.grace);
          assert.isTrue(seenByGrace.canImport);
          assert.deepStrictEqual(
            seenByGrace.emoji.find((emoji) => emoji.name === "fern")?.addedBy,
            { userId: team.linus.user.id, name: "Linus" },
          );
          assert.isTrue(seenByGrace.emoji.every((emoji) => emoji.canRemove));
          const seenByAda = yield* list(fetch, team, team.ada);
          // Ada owns the workspace: she may remove Linus's too.
          assert.isTrue(seenByAda.emoji.every((emoji) => emoji.canRemove));

          const served = yield* image(fetch, team, team.mary, fern.emoji.id);
          assert.strictEqual(served.status, 200);
          assert.strictEqual(served.headers.get("content-type"), "image/png");
          assert.strictEqual(served.headers.get("x-content-type-options"), "nosniff");
          assert.match(served.headers.get("content-security-policy") ?? "", /sandbox/);
          assert.match(served.headers.get("cache-control") ?? "", /immutable/);
          assert.match(served.headers.get("cache-control") ?? "", /private/);
          assert.strictEqual(served.headers.get("cross-origin-resource-policy"), "same-origin");
          const bytes = new Uint8Array(yield* Effect.promise(() => served.arrayBuffer()));
          assert.deepStrictEqual(bytes, pngOf(48, 32));
          const gif = yield* image(fetch, team, team.linus, party.emoji.id);
          assert.strictEqual(gif.headers.get("content-type"), "image/gif");
          yield* Effect.promise(() => gif.arrayBuffer());

          // Outside the workspace: the one 404 for a workspace, for both.
          assert.strictEqual((yield* image(fetch, team, team.eve, fern.emoji.id)).status, 404);
          yield* expectJson(
            yield* fetch(workspaceEmojiPath(team.workspaceId), { headers: bearer(team.eve.token) }),
            404,
            WorkspaceNotFound,
          );
          // A guest may not add one.
          yield* expectJson(
            yield* addRaw(fetch, team, team.mary, "mine", pngOf(16, 16)),
            403,
            WorkspaceActionNotAllowed,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a bad name, a taken one, a standard one, and images by their bytes",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const fetch = team.fetch;
          yield* add(fetch, team, team.linus, "fern");
          yield* expectJson(
            yield* addRaw(fetch, team, team.grace, "fern", pngOf(16, 16)),
            409,
            CustomEmojiNameTaken,
          );
          for (const name of ["Fern", "smile", "a".repeat(31), "", "ship it"]) {
            yield* expectJson(
              yield* addRaw(fetch, team, team.grace, name, pngOf(16, 16)),
              400,
              InvalidWorkspaceRequest,
            );
          }
          const refused = (bytes: Uint8Array) =>
            Effect.flatMap(addRaw(fetch, team, team.grace, "other", bytes), (response) =>
              expectJson(response, 400, CustomEmojiImageRefused),
            );
          assert.strictEqual((yield* refused(svgBytes)).reason, "not-an-image");
          assert.strictEqual((yield* refused(pngOf(513, 16))).reason, "too-many-pixels");
          assert.strictEqual(
            (yield* refused(pngOf(16, 16, { size: 256 * 1024 + 1 }))).reason,
            "too-large",
          );
          // An image of exactly the limit is taken.
          yield* add(fetch, team, team.grace, "biggest", pngOf(16, 16, { size: 256 * 1024 }));
          // Raw bytes need their own content type (the CSRF rule).
          yield* expectJson(
            yield* addRaw(fetch, team, team.grace, "plain", pngOf(16, 16), {
              ...bearer(team.grace.token),
              "content-type": "text/plain",
            }),
            400,
            InvalidWorkspaceRequest,
          );
          assert.deepStrictEqual(
            (yield* list(fetch, team, team.ada)).emoji.map((emoji) => emoji.name),
            ["biggest", "fern"],
          );
          // An animated WebP and an APNG move too; a still WebP does not.
          const spin = yield* add(fetch, team, team.grace, "spin", webpOf(40, 40, true));
          assert.deepInclude(spin.emoji, { animated: true, width: 40, height: 40 });
          const blink = yield* add(
            fetch,
            team,
            team.grace,
            "blink",
            pngOf(24, 24, { animated: true }),
          );
          assert.isTrue(blink.emoji.animated);
          const leaf = yield* add(fetch, team, team.grace, "leaf", webpOf(20, 20));
          assert.isFalse(leaf.emoji.animated);
        }),
      ),
    timeout,
  );

  it.live(
    "a member removes their own; owners and admins any; a removed one is gone for every reader",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const fetch = team.fetch;
          const linus = yield* add(fetch, team, team.linus, "linus-own");
          const grace = yield* add(fetch, team, team.grace, "grace-own");
          yield* expectJson(
            yield* removeRaw(fetch, team, team.linus, grace.emoji.id),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* removeRaw(fetch, team, team.mary, linus.emoji.id),
            403,
            WorkspaceActionNotAllowed,
          );
          const removed = yield* expectJson(
            yield* removeRaw(fetch, team, team.linus, linus.emoji.id),
            200,
            CustomEmojiRemoved,
          );
          assert.strictEqual(removed.emojiId, linus.emoji.id);
          yield* expectJson(
            yield* removeRaw(fetch, team, team.grace, linus.emoji.id),
            404,
            CustomEmojiNotFound,
          );
          yield* expectJson(
            yield* image(fetch, team, team.ada, linus.emoji.id),
            404,
            CustomEmojiNotFound,
          );
          yield* expectJson(
            yield* image(fetch, team, team.ada, "not-an-id"),
            404,
            CustomEmojiNotFound,
          );
          // Its name is free at once, and its bytes and row are gone.
          const again = yield* add(fetch, team, team.grace, "linus-own");
          assert.notStrictEqual(again.emoji.id, linus.emoji.id);
          assert.isFalse(
            team.memoryFiles.objects.has(customEmojiKey(team.workspaceId, linus.emoji.id)),
          );
          const rows = yield* onDatabase(team.database, customEmojiRowsForTests(team.workspaceId));
          assert.notInclude(
            rows.map((row) => row.id),
            linus.emoji.id,
          );
          // Ada removes Grace's.
          yield* expectJson(
            yield* removeRaw(fetch, team, team.ada, grace.emoji.id),
            200,
            CustomEmojiRemoved,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "stops at the workspace's limit",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          yield* onDatabase(
            team.database,
            fillCustomEmojiForTests(team.workspaceId, maxCustomEmoji - 1),
          );
          yield* add(team.fetch, team, team.linus, "last-one");
          yield* expectJson(
            yield* addRaw(team.fetch, team, team.linus, "one-more", pngOf(16, 16)),
            409,
            CustomEmojiLimitReached,
          );
        }),
      ),
    timeout * 3,
  );

  it.live(
    "stores the row before any byte, and deletes the bytes before the row",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const memory = makeMemoryFileStore();
          const statusesAtPut: Array<ReadonlyArray<string>> = [];
          const statusesAtRemove: Array<ReadonlyArray<string>> = [];
          const rowStatuses = onDatabase(
            team.database,
            customEmojiRowsForTests(team.workspaceId),
          ).pipe(Effect.map((rows) => rows.map((row) => row.status)));
          const watched = FileStore.of({
            ...memory.store,
            put: (key, bytes) =>
              rowStatuses.pipe(
                Effect.orDie,
                Effect.tap((statuses) => Effect.sync(() => statusesAtPut.push(statuses))),
                Effect.andThen(memory.store.put(key, bytes)),
              ),
            remove: (keys) =>
              rowStatuses.pipe(
                Effect.orDie,
                Effect.tap((statuses) => Effect.sync(() => statusesAtRemove.push(statuses))),
                Effect.andThen(memory.store.remove(keys)),
              ),
          });
          const logLines: Array<string> = [];
          const fetch = makeTestFetch(
            authFromBetterAuth(team.betterAuth),
            {
              workspaces: team.workspaces,
              rooms: team.rooms,
              customEmoji: CustomEmoji.fromDatabase(team.database, watched, {
                sweepOnly: [team.workspaceId],
              }),
            },
            logLines,
          );
          const added = yield* add(fetch, team, team.linus, "ordered");
          assert.deepStrictEqual(statusesAtPut, [["storing"]]);
          yield* expectJson(
            yield* removeRaw(fetch, team, team.linus, added.emoji.id),
            200,
            CustomEmojiRemoved,
          );
          assert.deepStrictEqual(statusesAtRemove, [["removing"]]);

          // A store that fails: the add answers 503, and nothing is left.
          memory.failNext("put");
          const failed = yield* addRaw(fetch, team, team.linus, "unlucky", pngOf(16, 16));
          assert.strictEqual(failed.status, 503);
          yield* bodyText(failed);
          assert.deepStrictEqual(
            yield* onDatabase(team.database, customEmojiRowsForTests(team.workspaceId)),
            [],
          );
          // Logs carry no name and no id.
          const logs = logLines.join("\n");
          for (const secret of ["ordered", "unlucky", added.emoji.id, team.workspaceId]) {
            assert.notInclude(logs, secret);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "the sweep removes a row left storing, and the bytes of a removal that stopped",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const memory = makeMemoryFileStore();
          const service = CustomEmoji.fromDatabase(team.database, memory.store, {
            sweepOnly: [team.workspaceId],
          });
          const fetch = makeTestFetch(authFromBetterAuth(team.betterAuth), {
            workspaces: team.workspaces,
            rooms: team.rooms,
            customEmoji: service,
          });
          // A removal whose bytes the store would not delete: the row waits.
          const kept = yield* add(fetch, team, team.linus, "kept");
          memory.failNext("remove");
          yield* expectJson(
            yield* removeRaw(fetch, team, team.linus, kept.emoji.id),
            200,
            CustomEmojiRemoved,
          );
          const key = customEmojiKey(team.workspaceId, kept.emoji.id);
          assert.isTrue(memory.objects.has(key));
          // A request that stopped after its bytes and before `ready` (its
          // Worker gone): the row stays storing, the bytes are there.
          const stopping = makeTestFetch(authFromBetterAuth(team.betterAuth), {
            workspaces: team.workspaces,
            rooms: team.rooms,
            customEmoji: CustomEmoji.fromDatabase(
              team.database,
              FileStore.of({
                ...memory.store,
                put: (putKey, bytes) =>
                  memory.store.put(putKey, bytes).pipe(Effect.andThen(Effect.die("stopped"))),
              }),
            ),
          });
          const stopped = yield* addRaw(stopping, team, team.linus, "stuck", pngOf(16, 16));
          assert.strictEqual(stopped.status, 500);
          yield* bodyText(stopped);
          const [stuck] = (yield* onDatabase(
            team.database,
            customEmojiRowsForTests(team.workspaceId),
          )).filter((row) => row.status === "storing");
          assert.isDefined(stuck);
          const stuckKey = customEmojiKey(team.workspaceId, stuck?.id ?? "");
          assert.isTrue(memory.objects.has(stuckKey));
          // Not yet old enough: the sweep leaves it.
          yield* service.sweep;
          assert.isFalse(memory.objects.has(key));
          assert.isTrue(memory.objects.has(stuckKey));
          yield* onDatabase(team.database, ageCustomEmojiForTests(stuck?.id ?? "", 60));
          // One run turns the row removing, deletes its bytes, then the row.
          yield* service.sweep;
          assert.isFalse(memory.objects.has(stuckKey));
          assert.deepStrictEqual(
            yield* onDatabase(team.database, customEmojiRowsForTests(team.workspaceId)),
            [],
          );
        }),
      ),
    timeout,
  );
});

describe("reactions with a custom emoji", () => {
  it.live(
    "react by name while the emoji exists, count with the others, and stay readable after a removal",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const sent = yield* send(team, team.ada, general, "Ship it");
          const messageId = sent.message.id;
          // A name the workspace has no emoji for is refused.
          yield* expectJson(
            yield* reactRaw(team, team.linus, general, messageId, ":fern:"),
            404,
            CustomEmojiNotFound,
          );
          const fern = yield* add(team.fetch, team, team.linus, "fern");
          const first = yield* expectJson(
            yield* reactRaw(team, team.linus, general, messageId, ":fern:"),
            200,
            MessageReactionChanged,
          );
          assert.deepStrictEqual(
            (first.message.reactions ?? []).map((reaction) => [reaction.emoji, reaction.count]),
            [[":fern:", 1]],
          );
          // Every installed app reads it: only its shape is checked.
          assert.isTrue(isShownEmoji(":fern:"));
          // Removed: anyone can still add to it, and it counts with the others.
          yield* expectJson(
            yield* removeRaw(team.fetch, team, team.linus, fern.emoji.id),
            200,
            CustomEmojiRemoved,
          );
          const grace = yield* expectJson(
            yield* reactRaw(team, team.grace, general, messageId, ":fern:"),
            200,
            MessageReactionChanged,
          );
          assert.deepStrictEqual(
            (grace.message.reactions ?? []).map((reaction) => [reaction.emoji, reaction.count]),
            [[":fern:", 2]],
          );
          // But no other made-up name, and taking one back always works.
          yield* expectJson(
            yield* reactRaw(team, team.grace, general, messageId, ":made-up:"),
            404,
            CustomEmojiNotFound,
          );
          const back = yield* expectJson(
            yield* reactRaw(team, team.linus, general, messageId, ":fern:", false),
            200,
            MessageReactionChanged,
          );
          assert.deepStrictEqual(
            (back.message.reactions ?? []).map((reaction) => [reaction.emoji, reaction.count]),
            [[":fern:", 1]],
          );
          // A form that is no reaction at all is a 400.
          yield* expectJson(
            yield* reactRaw(team, team.grace, general, messageId, ":Fern:"),
            400,
            InvalidWorkspaceRequest,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "count toward the message's limit of different emoji",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const sent = yield* send(team, team.ada, general, "So many");
          const unicode = ["😀", "😁", "😂", "🤣", "😃", "😄", "😅", "😆", "😉", "😊"];
          const more = ["😋", "😎", "😍", "😘", "🥰", "😗", "😙", "😚", "🙂"];
          for (const emoji of [...unicode, ...more]) {
            yield* expectJson(
              yield* reactRaw(team, team.linus, general, sent.message.id, emoji),
              200,
              MessageReactionChanged,
            );
          }
          yield* add(team.fetch, team, team.linus, "fern");
          yield* add(team.fetch, team, team.linus, "moss");
          assert.strictEqual(unicode.length + more.length + 1, maxReactionsPerMessage);
          yield* expectJson(
            yield* reactRaw(team, team.linus, general, sent.message.id, ":fern:"),
            200,
            MessageReactionChanged,
          );
          yield* expectJson(
            yield* reactRaw(team, team.linus, general, sent.message.id, ":moss:"),
            409,
            TooManyReactions,
          );
        }),
      ),
    timeout,
  );
});

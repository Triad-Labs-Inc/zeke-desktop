import { assert, describe, it } from "@effect/vitest";
import {
  Channel,
  ChannelList,
  channelFilesPath,
  channelMessagesPath,
  fileCompletePath,
  filePiecePath,
  FilePieceStored,
  FileUploadCompleted,
  FileUploadStarted,
  InvalidWorkspaceRequest,
  MessageSent,
  NotSignedIn,
  type SearchCursor,
  SearchResults,
  workspaceChannelsPath,
  WorkspaceNotFound,
  type WorkspaceSearchOptions,
  workspaceSearchPath,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { Effect, Predicate } from "effect";
import { fakeNotSignedInAuth, fakeSignedInAuth, makeTestFetch } from "./testBetterAuth.ts";
import type { TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  expectJson,
  jsonHeaders,
  jsonRequest,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * The search route, `GET …/search`, against the real local Postgres with
 * real Better Auth sessions (see `testRoutes.ts`). The team: Ada owns it,
 * Grace is an admin, Linus a member, Mary a guest, and Eve is outside it.
 * Who sees what in every case is `packages/db`'s `search.test.ts`; here
 * the route's own checks, its answer's shape, and a pass over each tab.
 */

const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.linus.token),
    });
    return (yield* expectJson(response, 200, ChannelList)).channels[0]?.id ?? "";
  });

const createChannel = (team: Team, name: string, visibility: "public" | "private") =>
  Effect.flatMap(
    team.fetch(
      workspaceChannelsPath(team.workspaceId),
      jsonRequest("POST", team.ada.token, { name, visibility }),
    ),
    (response) => expectJson(response, 200, Channel),
  );

const send = (
  team: Team,
  session: TestSession,
  channelId: string,
  text: string,
  fileIds: ReadonlyArray<string> = [],
) =>
  Effect.map(
    Effect.flatMap(
      team.fetch(
        channelMessagesPath(team.workspaceId, channelId),
        jsonRequest("POST", session.token, {
          clientMessageId: crypto.randomUUID(),
          text,
          ...(fileIds.length === 0 ? {} : { fileIds }),
        }),
      ),
      (response) => expectJson(response, 200, MessageSent),
    ),
    (sent) => sent.message,
  );

/** A one-piece file named `name`, uploaded and completed by `session`: its id. */
const upload = (team: Team, session: TestSession, channelId: string, name: string) =>
  Effect.gen(function* () {
    const bytes = new TextEncoder().encode("hello search");
    const started = yield* expectJson(
      yield* team.fetch(
        channelFilesPath(team.workspaceId, channelId),
        jsonRequest("POST", session.token, { name, size: bytes.length }),
      ),
      200,
      FileUploadStarted,
    );
    yield* expectJson(
      yield* team.fetch(filePiecePath(team.workspaceId, channelId, started.fileId, 1), {
        method: "PUT",
        headers: { ...bearer(session.token), "content-type": "application/octet-stream" },
        body: bytes,
      }),
      200,
      FilePieceStored,
    );
    yield* expectJson(
      yield* team.fetch(fileCompletePath(team.workspaceId, channelId, started.fileId), {
        method: "POST",
        headers: jsonHeaders(session.token),
      }),
      200,
      FileUploadCompleted,
    );
    return started.fileId;
  });

const search = (team: Team, session: TestSession, options: WorkspaceSearchOptions = {}) =>
  Effect.flatMap(
    team.fetch(workspaceSearchPath(team.workspaceId, options), {
      headers: bearer(session.token),
    }),
    (response) => expectJson(response, 200, SearchResults),
  );

/** A hit's own id. */
const idOf = (hit: SearchResults["hits"][number]) => {
  if (Predicate.isTagged(hit, "SearchMessageHit")) {
    return hit.messageId;
  }
  if (Predicate.isTagged(hit, "SearchFileHit")) {
    return hit.fileId;
  }
  if (Predicate.isTagged(hit, "SearchDocHit")) {
    return hit.docId;
  }
  return Predicate.isTagged(hit, "SearchChannelHit") ? hit.channelId : hit.userId;
};

const idsOf = (team: Team, session: TestSession, options: WorkspaceSearchOptions = {}) =>
  Effect.map(search(team, session, options), (results) => results.hits.map(idOf));

describe("searching a workspace", () => {
  it.live(
    "finds messages the person may read, with the operators' filters, in both orders and pages",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const secret = yield* createChannel(team, "secret", "private");
          const random = yield* createChannel(team, "random", "public");
          const first = yield* send(team, team.ada, generalId, "launch plan alpha");
          const second = yield* send(team, team.linus, generalId, "launch plan launch launch");
          const linked = yield* send(team, team.ada, generalId, "launch notes https://example.com");
          const hidden = yield* send(team, team.ada, secret.id, "launch plan secret");
          const elsewhere = yield* send(team, team.ada, random.id, "launch plan random");

          assert.deepStrictEqual(yield* idsOf(team, team.linus, { q: "launch" }), [
            elsewhere.id,
            linked.id,
            second.id,
            first.id,
          ]);
          assert.include(yield* idsOf(team, team.ada, { q: "launch" }), hidden.id);
          assert.deepStrictEqual(
            yield* idsOf(team, team.linus, { q: "launch", channelId: random.id }),
            [elsewhere.id],
          );
          // `in:` a private channel Linus is not in: nothing, as for no channel at all.
          assert.deepStrictEqual(
            yield* idsOf(team, team.linus, { q: "launch", channelId: secret.id }),
            [],
          );
          assert.deepStrictEqual(
            yield* idsOf(team, team.linus, { q: "plan", authorUserId: team.linus.user.id }),
            [second.id],
          );
          assert.deepStrictEqual(yield* idsOf(team, team.linus, { q: "launch", hasLink: true }), [
            linked.id,
          ]);
          // Mary, a guest, is in no channel with these; Eve is outside.
          assert.deepStrictEqual(yield* idsOf(team, team.mary, { q: "launch" }), []);
          yield* expectJson(
            yield* team.fetch(workspaceSearchPath(team.workspaceId, { q: "launch" }), {
              headers: bearer(team.eve.token),
            }),
            404,
            WorkspaceNotFound,
          );

          const relevant = yield* search(team, team.linus, { q: "launch", sort: "relevant" });
          const [hit] = relevant.hits;
          assert.strictEqual(hit === undefined ? undefined : idOf(hit), second.id);
          if (hit !== undefined && Predicate.isTagged(hit, "SearchMessageHit")) {
            assert.strictEqual(hit.channelName, "general");
            assert.strictEqual(hit.author?.name, "Linus");
            assert.strictEqual(hit.excerpt, "launch plan launch launch");
            assert.isFalse(hit.hasLink);
          } else {
            assert.fail("expected a message hit");
          }

          // Pages of two, in both orders, carry everything once.
          for (const sort of ["newest", "relevant"] as const) {
            const seen: Array<string> = [];
            let cursor: SearchCursor | undefined;
            for (let page = 0; page < 5; page += 1) {
              const results = yield* search(team, team.linus, {
                q: "launch",
                sort,
                limit: 2,
                cursor,
              });
              seen.push(...results.hits.map(idOf));
              if (results.nextCursor === null) {
                break;
              }
              assert.strictEqual(results.nextCursor.rank === null, sort === "newest");
              cursor = results.nextCursor;
            }
            assert.deepStrictEqual(
              seen.toSorted(),
              [first.id, second.id, linked.id, elsewhere.id].toSorted(),
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "finds files, channels and people, each by name",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const fileId = yield* upload(team, team.linus, generalId, "budget-2026_final.txt");
          const carrier = yield* send(team, team.linus, generalId, "the numbers", [fileId]);
          const engApi = yield* createChannel(team, "eng-api", "public");
          yield* createChannel(team, "eng-secret", "private");

          const files = yield* search(team, team.grace, { tab: "files", q: "budget final" });
          assert.strictEqual(files.tab, "files");
          const [file] = files.hits;
          if (file !== undefined && Predicate.isTagged(file, "SearchFileHit")) {
            assert.strictEqual(file.fileId, fileId);
            assert.strictEqual(file.messageId, carrier.id);
            assert.strictEqual(file.name, "budget-2026_final.txt");
            assert.strictEqual(file.fileType, "other");
            assert.isNull(file.kind);
            assert.strictEqual(file.author?.name, "Linus");
          } else {
            assert.fail("expected a file hit");
          }
          assert.deepStrictEqual(
            yield* idsOf(team, team.grace, { tab: "files", q: "budget", fileType: "image" }),
            [],
          );

          assert.deepStrictEqual(yield* idsOf(team, team.linus, { tab: "channels", q: "eng" }), [
            engApi.id,
          ]);
          const people = yield* search(team, team.linus, { tab: "people", q: "a" });
          assert.deepStrictEqual(people.hits.map(idOf), [
            team.ada.user.id,
            team.grace.user.id,
            team.mary.user.id,
          ]);
          const [ada] = people.hits;
          assert.deepStrictEqual(ada, {
            _tag: "SearchPersonHit",
            userId: team.ada.user.id,
            name: "Ada",
            image: null,
            role: "owner",
            isSelf: false,
          });
          // No email anywhere in the answer.
          const everyone = yield* team.fetch(
            workspaceSearchPath(team.workspaceId, { tab: "people" }),
            {
              headers: bearer(team.linus.token),
            },
          );
          const raw = yield* Effect.promise(() => everyone.text());
          assert.notInclude(raw, "@");
          // Mary, a guest in no channel, finds only herself.
          assert.deepStrictEqual(yield* idsOf(team, team.mary, { tab: "people" }), [
            team.mary.user.id,
          ]);
          assert.deepStrictEqual(yield* idsOf(team, team.mary, { tab: "channels" }), []);
        }),
      ),
    timeout,
  );

  it.live(
    "answers 400 for any query not of its form",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const base = workspaceSearchPath(team.workspaceId);
          const bad = [
            "?other=1",
            "?q=a&q=b",
            `?q=${"x".repeat(201)}`,
            "?q=%00",
            "?tab=agents",
            "?sort=oldest",
            "?fileType=png",
            "?hasFile=true",
            "?hasLink=0",
            "?limit=0",
            "?limit=51",
            "?limit=01",
            "?limit=abc",
            "?channelId=not-a-uuid",
            "?authorUserId=",
            "?afterKey=2026-01-01T00:00:00.000000Z",
            `?afterId=${crypto.randomUUID()}`,
            `?afterKey=yesterday&afterId=${crypto.randomUUID()}`,
            "?afterKey=2026-01-01T00:00:00.000000Z&afterId=nope",
            // A rank only for `relevant` messages or files, and always there.
            `?afterKey=2026-01-01T00:00:00.000000Z&afterId=${crypto.randomUUID()}&afterRank=0.1`,
            `?sort=relevant&afterKey=2026-01-01T00:00:00.000000Z&afterId=${crypto.randomUUID()}`,
            `?sort=relevant&afterKey=2026-01-01T00:00:00.000000Z&afterId=${crypto.randomUUID()}&afterRank=-1`,
            `?sort=relevant&afterKey=2026-01-01T00:00:00.000000Z&afterId=${crypto.randomUUID()}&afterRank=1e-50`,
            `?sort=relevant&afterKey=2026-01-01T00:00:00.000000Z&afterId=${crypto.randomUUID()}&afterRank=9e99`,
            `?afterKey=0000-01-01T00:00:00Z&afterId=${crypto.randomUUID()}`,
            `?tab=channels&afterKey=x&afterId=nope`,
            `?tab=people&afterKey=x&afterId=y&afterRank=1`,
          ];
          for (const query of bad) {
            yield* expectJson(
              yield* team.fetch(`${base}${query}`, { headers: bearer(team.linus.token) }),
              400,
              InvalidWorkspaceRequest,
            );
          }
          // The longest `q`, and each tab's cursor of its own form, are fine.
          for (const query of [
            `?q=${"x".repeat(200)}`,
            `?sort=relevant&afterKey=2026-01-01T00:00:00.000000Z&afterId=${crypto.randomUUID()}&afterRank=6.07927e-05`,
            `?tab=channels&afterKey=general&afterId=${crypto.randomUUID()}`,
            "?tab=people&afterKey=Ada&afterId=some-user-id",
          ]) {
            yield* expectJson(
              yield* team.fetch(`${base}${query}`, { headers: bearer(team.linus.token) }),
              200,
              SearchResults,
            );
          }
        }),
      ),
    timeout,
  );

  it.effect(
    "answers 401 without credentials, 503 without a database, and 404 for another method",
    () =>
      Effect.gen(function* () {
        const fetch = makeTestFetch(fakeNotSignedInAuth);
        const workspaceId = crypto.randomUUID();
        yield* expectJson(yield* fetch(workspaceSearchPath(workspaceId)), 401, NotSignedIn);
        const fake = makeTestFetch(fakeSignedInAuth);
        yield* expectJson(
          yield* fake(workspaceSearchPath(workspaceId)),
          503,
          WorkspacesUnavailable,
        );
        for (const [method, path] of [
          ["POST", workspaceSearchPath(workspaceId)],
          ["GET", `${workspaceSearchPath(workspaceId)}/other`],
        ] as const) {
          const response = yield* fake(path, {
            method,
            headers: { "content-type": "application/json" },
            ...(method === "GET" ? {} : { body: "{}" }),
          });
          assert.strictEqual(response.status, 404, `${method} ${path}`);
        }
      }),
    timeout,
  );
});

import { assert, describe, it } from "@effect/vitest";
import { channelMessagesPath, type MessagesViewEncoded } from "@zeke/shared";
import { Effect, Layer } from "effect";
import { afterEach } from "vitest";
import { IpcChannel } from "../src/ipc.ts";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { Channels } from "../src/main/channels/Channels.ts";
import type { Members } from "../src/main/members/Members.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import { Search, searchNotices } from "../src/main/search/Search.ts";
import { makeSearchIpcHandlers } from "../src/main/search/searchIpc.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import type { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import type { SearchHitEncoded } from "../src/searchIpc.ts";
import {
  ada,
  grace,
  holdRequests,
  json,
  makeWorld,
  requestUrl,
  scheme,
  sealForTest,
  settle,
  type FakeServer,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";
import { installChannelRoutes, makeChannelsWorld, waitForChannels } from "./channelsFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import {
  installMessageRoutes,
  makeMessagesWorld,
  messagesLayer,
  waitForMessages,
} from "./messagesFakes.ts";
import { makeWorkspacesWorld, serverAddressOf, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * Workspace search in the main process (`Search.ts`, `searchIpc.ts`), over
 * the fake server: the window's arguments are checked before anything is
 * asked, a page comes back encoded for IPC, a refusal comes back as one
 * calm sentence, and opening a hit shows its channel, its thread or its
 * main list, and brings its message into view.
 */

type Services = Search | Messages | Channels | Members | Workspaces | Accounts;

/**
 * `GET …/search` on the fake server: answers `answer` (a page of `hits`
 * by default) and records each query in `queries`.
 */
const installSearchRoute = (server: FakeServer) => {
  const route = {
    hits: [] as Array<SearchHitEncoded>,
    answer: undefined as { status: number; body: unknown } | undefined,
    queries: [] as Array<URLSearchParams>,
  };
  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    if (!/^\/api\/workspaces\/[^/]+\/search$/.test(url.pathname)) {
      return answering(input, init);
    }
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    server.requests.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      headers,
      body: undefined,
    });
    const token = headers["authorization"]?.replace(/^Bearer /, "");
    if (token === undefined || server.sessions.get(token) === undefined) {
      return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    }
    route.queries.push(url.searchParams);
    if (route.answer !== undefined) {
      return json(route.answer.status, route.answer.body);
    }
    return json(200, {
      _tag: "SearchResults",
      tab: url.searchParams.get("tab") ?? "messages",
      hits: route.hits,
      nextCursor: null,
    });
  };
  return route;
};

/**
 * Ada, signed in here, owns the Analytical Engine with Grace. In
 * "general", Ada asked "A question" and Grace answered in its thread;
 * Grace wrote "A plan". "design" is a second channel they are both in.
 */
const adaWorld = () => {
  const world = makeWorld({ cache: Cache.layer({ folder: makeCacheFolder() }) });
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const messageRoutes = installMessageRoutes(world.server, routes);
  const searchRoute = installSearchRoute(world.server);
  const token = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  const workspace = world.server.workspaces.find((candidate) => candidate.id === engine);
  if (workspace === undefined) throw new Error("No workspace");
  const general = routes.generalOf(workspace);
  const design = routes.addChannel(engine, "design", "public", [ada, grace], grace);
  const question = messageRoutes.post(general, ada, "A question");
  const plan = messageRoutes.post(general, grace, "A plan");
  const answer = messageRoutes.reply(question, grace, "An answer");
  messageRoutes.post(design, grace, "Mockups are up");
  return {
    world,
    routes,
    messageRoutes,
    searchRoute,
    token,
    engine,
    general,
    design,
    question,
    plan,
    answer,
  };
};

type AdaWorld = ReturnType<typeof adaWorld>;

/** Runs `use` once start-up has settled and general's messages loaded. */
const run = <A, E>(world: TestWorld, use: Effect.Effect<A, E, Services>) => {
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(),
    scheme,
    fetch: world.server.fetch,
  });
  return Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status === "signed-in"));
    yield* waitForWorkspaces((view) =>
      view.accounts.every((account) => account.status !== "loading"),
    );
    yield* waitForChannels((view) => view.workspace?.status === "loaded");
    yield* waitForMessages((view) => view.channel?.status === "loaded");
    return yield* use;
  }).pipe(
    Effect.provide(
      Search.layer.pipe(
        Layer.provide(server),
        Layer.provideMerge(
          messagesLayer(
            world,
            makeWorkspacesWorld(),
            makeMembersWorld(),
            makeChannelsWorld(),
            makeMessagesWorld(),
          ),
        ),
      ),
    ),
  );
};

const settleALot = Effect.gen(function* () {
  for (let index = 0; index < 20; index += 1) yield* settle;
});

const searchRequests = (setup: AdaWorld) =>
  setup.world.server.requests.filter((request) => request.path.endsWith("/search"));

const shownIds = (view: MessagesViewEncoded) =>
  view.channel?.messages.map((message) => message.id) ?? [];

/** Grace's "A plan", as a search hit. */
const planHit = (setup: AdaWorld): SearchHitEncoded => ({
  _tag: "SearchMessageHit",
  messageId: setup.plan.id,
  sequence: 2,
  parentMessageId: null,
  channelId: setup.general.id,
  channelKind: "channel",
  channelName: "general",
  channelVisibility: "public",
  people: [],
  slackPeople: [],
  author: { _tag: "Person", userId: grace.id, name: grace.name, image: null },
  slackAuthor: null,
  excerpt: "A plan",
  excerptCutBefore: false,
  excerptCut: false,
  createdAt: "2026-11-02T10:00:00.000Z",
  replyCount: 0,
  fileCount: 0,
  hasLink: false,
});

afterEach(removeCacheFolders);

describe("Searching from the window", () => {
  it.effect("asks the server with Ada's token and answers the page, encoded for IPC", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.searchRoute.hits = [planHit(setup)];
      yield* run(
        setup.world,
        Effect.gen(function* () {
          const handlers = yield* makeSearchIpcHandlers;
          const answer = yield* handlers[IpcChannel.searchWorkspace]({
            accountId: ada.id,
            workspaceId: setup.engine,
            options: { q: "plan", tab: "messages", channelId: setup.general.id, sort: "relevant" },
          });
          assert.deepStrictEqual(answer, {
            status: "loaded",
            results: {
              _tag: "SearchResults",
              tab: "messages",
              hits: [planHit(setup)],
              nextCursor: null,
            },
          });
          const query = setup.searchRoute.queries[0];
          assert.strictEqual(query?.get("q"), "plan");
          assert.strictEqual(query?.get("channelId"), setup.general.id);
          assert.strictEqual(query?.get("sort"), "relevant");
          assert.strictEqual(
            searchRequests(setup)[0]?.headers["authorization"],
            `Bearer ${setup.token}`,
          );
        }),
      );
    }),
  );

  it.effect("searches docs with in: and from:, answering doc hits encoded for IPC", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const docHit: SearchHitEncoded = {
        _tag: "SearchDocHit",
        docId: "50000000-0000-4000-8000-000000000001",
        docKind: "doc",
        spaceId: null,
        title: "Board update",
        ownerId: grace.id,
        ownerName: grace.name,
        isOwner: false,
        isShared: true,
        role: "comment",
        sharedChannelNames: ["design"],
        excerpt: "the board wants it",
        excerptCutBefore: true,
        excerptCut: false,
        editedAt: "2026-11-02T10:00:00.000Z",
        updatedAt: "2026-11-02T10:00:00.000Z",
      };
      setup.searchRoute.hits = [docHit];
      yield* run(
        setup.world,
        Effect.gen(function* () {
          const handlers = yield* makeSearchIpcHandlers;
          const answer = yield* handlers[IpcChannel.searchWorkspace]({
            accountId: ada.id,
            workspaceId: setup.engine,
            options: {
              q: "board",
              tab: "docs",
              channelId: setup.design.id,
              authorUserId: grace.id,
              sort: "newest",
            },
          });
          assert.deepStrictEqual(answer, {
            status: "loaded",
            results: { _tag: "SearchResults", tab: "docs", hits: [docHit], nextCursor: null },
          });
          const query = setup.searchRoute.queries[0];
          assert.strictEqual(query?.get("tab"), "docs");
          assert.strictEqual(query?.get("channelId"), setup.design.id);
          assert.strictEqual(query?.get("authorUserId"), grace.id);
        }),
      );
    }),
  );

  it.effect("asks nothing of the server for arguments that are not valid", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        Effect.gen(function* () {
          const handlers = yield* makeSearchIpcHandlers;
          const search = handlers[IpcChannel.searchWorkspace];
          const valid = { accountId: ada.id, workspaceId: setup.engine };
          for (const input of [
            undefined,
            "plan",
            { ...valid },
            { ...valid, options: { q: "x".repeat(201) } },
            { ...valid, options: { tab: "agents" } },
            { ...valid, options: { channelId: "general" } },
            { ...valid, options: { limit: 0 } },
            { ...valid, options: { limit: 1.5 } },
            { ...valid, options: { fileType: "spreadsheet" } },
            { ...valid, options: { cursor: { key: "a" } } },
            { accountId: 7, workspaceId: setup.engine, options: {} },
          ]) {
            assert.deepStrictEqual(yield* search(input), {
              status: "error",
              message: searchNotices.refused,
            });
          }
          yield* handlers[IpcChannel.openSearchResult]({
            ...valid,
            target: { channelId: setup.design.id, parentMessageId: null, messageId: "nope" },
          });
          // A thread's parent without its message is neither a message nor a channel.
          yield* handlers[IpcChannel.openSearchResult]({
            ...valid,
            target: {
              channelId: setup.design.id,
              parentMessageId: setup.question.id,
              messageId: null,
            },
          });
          yield* settleALot;
          assert.lengthOf(searchRequests(setup), 0);
          const view = yield* (yield* Channels).view;
          assert.strictEqual(view.workspace?.selectedChannelId, setup.general.id);
        }),
      );
    }),
  );

  it.effect("answers one calm sentence for each refusal", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        Effect.gen(function* () {
          const search = yield* Search;
          const cases = [
            [404, "WorkspaceNotFound", searchNotices.noWorkspace],
            [403, "WorkspaceActionNotAllowed", searchNotices.notAllowed],
            [400, "InvalidWorkspaceRequest", searchNotices.refused],
            [500, "Unavailable", searchNotices.unreachable],
          ] as const;
          for (const [status, tag, message] of cases) {
            setup.searchRoute.answer = { status, body: { _tag: tag, message: "No." } };
            const answer = yield* search.searchWorkspace(ada.id, setup.engine, { q: "plan" });
            assert.deepStrictEqual(answer, { status: "error", message }, tag);
          }
        }),
      );
    }),
  );

  it.effect("says to sign in again when the token is refused, and checks the account", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        Effect.gen(function* () {
          setup.world.server.sessions.delete(setup.token);
          const answer = yield* (yield* Search).searchWorkspace(ada.id, setup.engine, {
            q: "plan",
          });
          assert.deepStrictEqual(answer, { status: "error", message: searchNotices.signedOut });
          yield* waitForView((view) =>
            view.accounts.some((account) => account.status === "signed-out"),
          );
        }),
      );
    }),
  );

  it.effect("says to sign in for an account not signed in here, asking nothing", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        Effect.gen(function* () {
          const answer = yield* (yield* Search).searchWorkspace(grace.id, setup.engine, {});
          assert.deepStrictEqual(answer, { status: "error", message: searchNotices.signedOut });
          assert.lengthOf(searchRequests(setup), 0);
        }),
      );
    }),
  );
});

describe("Opening a search result", () => {
  it.effect("shows another channel's main list and brings the message into view", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const mockups = setup.messageRoutes.messagesOf(setup.design.id).at(-1);
      if (mockups === undefined) throw new Error("No message");
      yield* run(
        setup.world,
        Effect.gen(function* () {
          const handlers = yield* makeSearchIpcHandlers;
          yield* handlers[IpcChannel.openSearchResult]({
            accountId: ada.id,
            workspaceId: setup.engine,
            target: { channelId: setup.design.id, parentMessageId: null, messageId: mockups.id },
          });
          const view = yield* waitForMessages(
            (current) => current.channel?.reveal?.messageId === mockups.id,
          );
          assert.strictEqual(view.channel?.channelId, setup.design.id);
          assert.isNull(view.channel?.thread ?? null);
        }),
      );
    }),
  );

  it.effect(
    "opens a reply's thread and brings the reply into view there, not in the main list",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        yield* run(
          setup.world,
          Effect.gen(function* () {
            yield* (yield* Search).openResult(
              { accountId: ada.id, workspaceId: setup.engine, channelId: setup.general.id },
              { parentMessageId: setup.question.id, messageId: setup.answer.id },
            );
            const view = yield* waitForMessages(
              (current) =>
                current.channel?.thread?.parentMessageId === setup.question.id &&
                current.channel.reveal !== undefined,
            );
            assert.deepStrictEqual(view.channel?.reveal, {
              messageId: setup.answer.id,
              threadParentId: setup.question.id,
              id: view.channel?.reveal?.id ?? -1,
            });
            assert.include(
              view.channel?.thread?.replies.map((reply) => reply.id) ?? [],
              setup.answer.id,
            );

            // Its thread closed before the window brought it into view: the
            // ask no longer names the reply, so the window drops it.
            yield* (yield* Messages).closeThread(ada.id, setup.engine, setup.general.id);
            const closed = yield* waitForMessages(
              (current) => current.channel?.thread === null && current.channel.reveal !== undefined,
            );
            assert.isNull(closed.channel?.reveal?.messageId ?? null);
            assert.isUndefined(closed.channel?.reveal?.threadParentId);
          }),
        );
      }),
  );

  it.effect("closes an open thread to show a main-list message", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        Effect.gen(function* () {
          const messages = yield* Messages;
          yield* messages.openThread(ada.id, setup.engine, setup.general.id, setup.question.id);
          yield* waitForMessages(
            (view) => view.channel?.thread?.parentMessageId === setup.question.id,
          );
          yield* (yield* Search).openResult(
            { accountId: ada.id, workspaceId: setup.engine, channelId: setup.general.id },
            { parentMessageId: null, messageId: setup.plan.id },
          );
          const view = yield* waitForMessages(
            (current) => current.channel?.reveal?.messageId === setup.plan.id,
          );
          assert.isNull(view.channel?.thread ?? null);
        }),
      );
    }),
  );

  it.effect("shows a public channel Ada has not joined, found by name, as from Browse", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const lab = setup.routes.addChannel(setup.engine, "lab", "public", [grace], grace);
      yield* run(
        setup.world,
        Effect.gen(function* () {
          const handlers = yield* makeSearchIpcHandlers;
          yield* handlers[IpcChannel.openSearchResult]({
            accountId: ada.id,
            workspaceId: setup.engine,
            target: { channelId: lab.id, parentMessageId: null, messageId: null },
          });
          const view = yield* waitForChannels(
            (current) => current.workspace?.selectedChannelId === lab.id,
          );
          assert.strictEqual(view.workspace?.viewedChannel?.id, lab.id);
          const shown = yield* (yield* Messages).view;
          assert.isUndefined(shown.channel?.reveal);
        }),
      );
    }),
  );

  it.effect("pages back through the main list until an older message is loaded", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.messageRoutes.postMany(setup.general, grace, 120);
      yield* run(
        setup.world,
        Effect.gen(function* () {
          assert.notInclude(shownIds(yield* (yield* Messages).view), setup.plan.id);
          yield* (yield* Search).openResult(
            { accountId: ada.id, workspaceId: setup.engine, channelId: setup.general.id },
            { parentMessageId: null, messageId: setup.plan.id },
          );
          const view = yield* waitForMessages(
            (current) => current.channel?.reveal?.messageId === setup.plan.id,
          );
          assert.include(shownIds(view), setup.plan.id);
        }),
      );
    }),
  );

  it.effect("says so calmly when the hit's channel cannot be shown", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(
        setup.world,
        Effect.gen(function* () {
          yield* (yield* Search).openResult(
            {
              accountId: ada.id,
              workspaceId: setup.engine,
              channelId: "00000000-0000-4000-8000-000000000404",
            },
            { parentMessageId: null, messageId: setup.plan.id },
          );
          const view = yield* waitForMessages(
            (current) => current.notice === searchNotices.notOpened,
          );
          assert.strictEqual(view.channel?.channelId, setup.general.id);
        }),
      );
    }),
  );

  it.effect("stops bringing a message into view once Ada's results show again", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.messageRoutes.postMany(setup.general, grace, 120);
      yield* run(
        setup.world,
        Effect.gen(function* () {
          const search = yield* Search;
          const page = holdRequests(
            setup.world,
            channelMessagesPath(setup.engine, setup.general.id),
            { count: 1 },
          );
          yield* search.openResult(
            { accountId: ada.id, workspaceId: setup.engine, channelId: setup.general.id },
            { parentMessageId: null, messageId: setup.plan.id },
          );
          for (let tries = 0; tries < 200 && page.held() === 0; tries += 1) yield* settle;
          assert.strictEqual(page.held(), 1);
          yield* search.stopOpening;
          page.release();
          yield* settleALot;
          const view = yield* (yield* Messages).view;
          assert.isUndefined(view.channel?.reveal);
        }),
      );
    }),
  );
});

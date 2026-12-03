import { assert, describe, it } from "@effect/vitest";
import { type MessagesViewEncoded, removeLinkPreviewPath } from "@zeke/shared";
import { Effect, Logger, Random } from "effect";
import { afterEach } from "vitest";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { Channels } from "../src/main/channels/Channels.ts";
import type { Live } from "../src/main/live/Live.ts";
import type { Members } from "../src/main/members/Members.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import type { Unread } from "../src/main/unread/Unread.ts";
import { notices, Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  makeWorld,
  requestUrl,
  sealForTest,
  settle,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";
import { installChannelRoutes, makeChannelsWorld, waitForChannels } from "./channelsFakes.ts";
import { type LiveWorld, liveLayer, makeLiveWorld, waitForLive, waitUntil } from "./liveFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import {
  type FakeLinkPreview,
  type FakeMessage,
  installMessageRoutes,
  makeMessagesWorld,
  waitForMessages,
} from "./messagesFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * Link previews in the main process (`messageLinkPreviews.ts`, the view,
 * the cache's layout 19 and the workspace's switch), with the fake server,
 * the fake room and a real local cache: previews carried into the view and
 * the cache, the author's Remove preview shown at once and the server's
 * answer taking over, Show previews, a failure with Try again and Dismiss,
 * nothing for someone else's message, the switch hiding the cards and,
 * turned back on, reading the channels again; and no log line naming a
 * link or a title.
 */

type Services = Unread | Live | Messages | Channels | Members | Workspaces | Accounts | Cache;

const ledger: FakeLinkPreview = {
  position: 0,
  url: "https://ledger.example/billing",
  state: "ready",
  source: "page",
  siteName: "The Daily Ledger",
  title: "Why small teams move to annual billing",
  description: "Fewer invoices, steadier cash flow.",
  hasImage: true,
  hasIcon: true,
  imageWidth: 1200,
  imageHeight: 630,
};

const fernhill: FakeLinkPreview = {
  position: 1,
  url: "https://fernhill.example/",
  state: "ready",
  source: "page",
  siteName: "Fernhill",
  title: "Plans and pricing",
  hasImage: false,
  hasIcon: false,
};

/**
 * Ada, signed in here, owns the Analytical Engine, with Grace as a member.
 * Its "general" holds Grace's message with one preview and Ada's with two;
 * #plans, private, has a message of Ada's with one.
 */
const adaWorld = () => {
  const folder = makeCacheFolder();
  const world = makeWorld({ cache: Cache.layer({ folder }) });
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const messageRoutes = installMessageRoutes(world.server, routes);
  const liveWorld = makeLiveWorld(world);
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
  workspace.linkPreviews = true;
  const general = routes.generalOf(workspace);
  const graces = messageRoutes.post(general, grace, "Look: https://ledger.example/billing");
  graces.linkPreviews = [{ ...ledger }];
  const adas = messageRoutes.post(
    general,
    ada,
    "Both: https://ledger.example/billing and fernhill.example",
  );
  adas.linkPreviews = [{ ...ledger }, { ...fernhill }];
  const plans = routes.addChannel(engine, "plans", "private", [ada, grace], grace);
  const planned = messageRoutes.post(plans, ada, "Plan: fernhill.example");
  planned.linkPreviews = [{ ...fernhill, position: 0 }];
  return {
    folder,
    world,
    workspace,
    liveWorld,
    messageRoutes,
    engine,
    general,
    plans,
    graces,
    adas,
  };
};

type AdaWorld = ReturnType<typeof adaWorld>;

/** No randomness: every pause is exactly its middle value. */
const middleRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };

/** Every line logged, to check none holds a link or a title. */
const logged: Array<string> = [];
const captureLogs = Logger.layer([
  Logger.make((options) => {
    logged.push(JSON.stringify(Logger.formatStructured.log(options)));
  }),
]);

/** Lets background work run, without moving the clock. */
const settleALot = Effect.gen(function* () {
  for (let index = 0; index < 20; index += 1) yield* settle;
});

/** Runs `use` once start-up has settled and Ada's connection is open. */
const run = <A, E>(world: TestWorld, liveWorld: LiveWorld, use: Effect.Effect<A, E, Services>) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status === "signed-in"));
    yield* waitForWorkspaces((view) =>
      view.accounts.every((account) => account.status !== "loading"),
    );
    yield* waitForChannels((view) => view.workspace?.status === "loaded");
    yield* waitForMessages((view) => view.channel?.status === "loaded");
    yield* waitUntil("the connection open", () => liveWorld.room.openSockets().length > 0);
    yield* waitForLive((view) => view.workspace?.connection === "connected");
    yield* settleALot;
    return yield* use;
  }).pipe(
    Effect.provide([
      liveLayer(
        world,
        makeWorkspacesWorld(),
        makeMembersWorld(),
        makeChannelsWorld(),
        makeMessagesWorld(),
        liveWorld,
      ),
      captureLogs,
    ]),
    Effect.provideService(Random.Random, middleRandom),
  );

afterEach(() => {
  removeCacheFolders();
  logged.length = 0;
});

/**
 * Holds the answer to the next request to `heldPath`, read when it
 * arrives (the server has saved it), until `release`.
 */
const holdAnswer = (world: TestWorld, heldPath: string) => {
  const answering = world.server.answer;
  const release = Promise.withResolvers<void>();
  let held = 0;
  world.server.answer = async (input, init) => {
    if (requestUrl(input).pathname !== heldPath || held >= 1) {
      return answering(input, init);
    }
    held += 1;
    const answer = await answering(input, init);
    await release.promise;
    return answer;
  };
  return { release: () => release.resolve(), held: () => held };
};

const rowOf = (view: MessagesViewEncoded, message: FakeMessage) =>
  view.channel?.messages.find((candidate) => candidate.id === message.id);

/** The links of `message`'s cards in the view, `undefined` with no row. */
const cardsOf = (view: MessagesViewEncoded, message: FakeMessage) =>
  rowOf(view, message)?.linkPreviews?.map((preview) => preview.url) ?? [];

/** The `url` of a Remove preview's body, `undefined` for none. */
const urlOfBody = (body: string | undefined): unknown => {
  const parsed: unknown = JSON.parse(body ?? "{}");
  return typeof parsed === "object" && parsed !== null && "url" in parsed ? parsed.url : undefined;
};

/** The requests to change link previews Ada's app sent, as `remove <url>` or `show`. */
const changesSent = (world: TestWorld) =>
  world.server.requests
    .filter((request) => /\/link-previews\/(remove|show)/.test(request.path))
    .map((request) =>
      request.path.includes("/remove") ? `remove ${String(urlOfBody(request.body))}` : "show",
    );

const removePath = (setup: AdaWorld, message: FakeMessage) =>
  removeLinkPreviewPath(setup.engine, message.channelId, message.id);

/** The newest pages of `channelId` Ada's app read. */
const newestReads = (setup: AdaWorld, channelId: string) =>
  setup.world.server.requests.filter(
    (request) =>
      request.method === "GET" &&
      request.path.includes(`/channels/${channelId}/messages?`) &&
      !request.path.includes("Position=") &&
      !request.path.includes("changedAfter="),
  ).length;

describe("Link previews in the view and the cache", () => {
  it.effect("carries a message's previews into the view, and keeps them in the cache", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, general, graces, adas } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const view = yield* (yield* Messages).view;
          assert.deepStrictEqual(rowOf(view, adas)?.linkPreviews, [ledger, fernhill]);
          assert.deepStrictEqual(cardsOf(view, graces), [ledger.url]);
          assert.isUndefined(view.channel?.linkPreviewsOff);
          const cached = yield* (yield* Cache).newestMessages(
            { accountId: ada.id, workspaceId: setup.engine, channelId: general.id },
            50,
          );
          const kept = cached?.messages.find((message) => message.id === adas.id);
          assert.deepStrictEqual(kept?.linkPreviews, [ledger, fernhill]);
        }),
      );
    }),
  );
});

describe("Remove preview and Show previews", () => {
  it.effect("removes a card at once, then the server's answer takes over", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, general, adas } = setup;
      const held = holdAnswer(world, removePath(setup, adas));
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          yield* messages.removeLinkPreview(ada.id, setup.engine, general.id, adas.id, ledger.url);
          // At once, before the server answers.
          const now = yield* messages.view;
          assert.deepStrictEqual(cardsOf(now, adas), [fernhill.url]);
          assert.isTrue(rowOf(now, adas)?.linkPreviewsRemoved);
          assert.deepStrictEqual(now.channel?.linkPreviewChanges, [
            { messageId: adas.id, action: "remove", status: "out" },
          ]);
          yield* waitUntil("the remove sent", () => held.held() === 1);
          held.release();
          const after = yield* waitForMessages(
            (view) => view.channel?.linkPreviewChanges === undefined,
          );
          assert.deepStrictEqual(cardsOf(after, adas), [fernhill.url]);
          assert.isTrue(rowOf(after, adas)?.linkPreviewsRemoved);
          assert.deepStrictEqual(changesSent(world), [`remove ${ledger.url}`]);
          // The cache took the answer too.
          const cached = yield* (yield* Cache).newestMessages(
            { accountId: ada.id, workspaceId: setup.engine, channelId: general.id },
            50,
          );
          const kept = cached?.messages.find((message) => message.id === adas.id);
          assert.deepStrictEqual(
            kept?.linkPreviews?.map((preview) => preview.url),
            [fernhill.url],
          );
          assert.isTrue(kept?.linkPreviewsRemoved);

          // Show previews brings it back.
          yield* messages.showLinkPreviews(ada.id, setup.engine, general.id, adas.id);
          const shown = yield* waitForMessages(
            (view) =>
              view.channel?.linkPreviewChanges === undefined && cardsOf(view, adas).length === 2,
          );
          assert.isUndefined(rowOf(shown, adas)?.linkPreviewsRemoved);
          assert.deepStrictEqual(changesSent(world), [`remove ${ledger.url}`, "show"]);
        }),
      );
      const logs = logged.join("\n");
      assert.notInclude(logs, "ledger.example");
      assert.notInclude(logs, "fernhill.example");
      assert.notInclude(logs, "Daily Ledger");
    }),
  );

  it.effect("a second removal waits behind the first, and both cards stay gone meanwhile", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, general, adas } = setup;
      const held = holdAnswer(world, removePath(setup, adas));
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          yield* messages.removeLinkPreview(ada.id, setup.engine, general.id, adas.id, ledger.url);
          yield* waitUntil("the remove sent", () => held.held() === 1);
          yield* messages.removeLinkPreview(
            ada.id,
            setup.engine,
            general.id,
            adas.id,
            fernhill.url,
          );
          assert.deepStrictEqual(cardsOf(yield* messages.view, adas), []);
          assert.deepStrictEqual(changesSent(world), [`remove ${ledger.url}`]);
          held.release();
          const after = yield* waitForMessages(
            (view) => view.channel?.linkPreviewChanges === undefined,
          );
          assert.deepStrictEqual(cardsOf(after, adas), []);
          assert.deepStrictEqual(changesSent(world), [
            `remove ${ledger.url}`,
            `remove ${fernhill.url}`,
          ]);
        }),
      );
    }),
  );

  it.effect(
    "does nothing for someone else's message, a message from Slack, or a link it has no card of",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, liveWorld, general, graces, adas, messageRoutes } = setup;
        const slackOne = messageRoutes.post(
          general,
          ada,
          "From Slack: https://ledger.example/billing",
        );
        slackOne.slackAuthor = {
          slackPersonId: "00000000-0000-4000-8000-00000000a001",
          name: "Ada in Slack",
          kind: "person",
          company: null,
          hasPicture: false,
        };
        slackOne.linkPreviews = [{ ...ledger, source: "slack" }];
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const messages = yield* Messages;
            yield* messages.removeLinkPreview(
              ada.id,
              setup.engine,
              general.id,
              graces.id,
              ledger.url,
            );
            yield* messages.removeLinkPreview(
              ada.id,
              setup.engine,
              general.id,
              slackOne.id,
              ledger.url,
            );
            yield* messages.removeLinkPreview(
              ada.id,
              setup.engine,
              general.id,
              adas.id,
              "https://elsewhere.example/",
            );
            // Nothing was removed, so nothing comes back.
            yield* messages.showLinkPreviews(ada.id, setup.engine, general.id, adas.id);
            yield* settleALot;
            const view = yield* messages.view;
            assert.deepStrictEqual(changesSent(world), []);
            assert.isUndefined(view.channel?.linkPreviewChanges);
            assert.deepStrictEqual(cardsOf(view, graces), [ledger.url]);
          }),
        );
      }),
  );

  it.effect("fails offline with Try again and Dismiss, and a refusal says not allowed", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, liveWorld, general, adas, messageRoutes } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const messages = yield* Messages;
          world.server.mode = "down";
          yield* messages.removeLinkPreview(ada.id, setup.engine, general.id, adas.id, ledger.url);
          const failed = yield* waitForMessages(
            (view) => view.channel?.linkPreviewChanges?.[0]?.status === "failed",
          );
          assert.deepStrictEqual(failed.channel?.linkPreviewChanges, [
            { messageId: adas.id, action: "remove", status: "failed", problem: "offline" },
          ]);
          // The card is back as the server has it.
          assert.deepStrictEqual(cardsOf(failed, adas), [ledger.url, fernhill.url]);
          world.server.mode = "up";
          yield* messages.retryLinkPreviewChange(ada.id, setup.engine, general.id, adas.id);
          const done = yield* waitForMessages(
            (view) => view.channel?.linkPreviewChanges === undefined,
          );
          assert.deepStrictEqual(cardsOf(done, adas), [fernhill.url]);

          messageRoutes.hooks.linkPreviewRefusal = {
            status: 403,
            tag: "WorkspaceActionNotAllowed",
          };
          yield* messages.showLinkPreviews(ada.id, setup.engine, general.id, adas.id);
          const refused = yield* waitForMessages(
            (view) => view.channel?.linkPreviewChanges?.[0]?.status === "failed",
          );
          assert.deepStrictEqual(refused.channel?.linkPreviewChanges, [
            { messageId: adas.id, action: "show", status: "failed", problem: "not-allowed" },
          ]);
          yield* messages.dismissLinkPreviewFailure(ada.id, setup.engine, general.id, adas.id);
          assert.isUndefined((yield* messages.view).channel?.linkPreviewChanges);
        }),
      );
    }),
  );
});

describe("The workspace's switch", () => {
  it.effect(
    "off hides the cards in the view; turned on again, it drops the cached runs and reads the channel on screen afresh",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, workspace, liveWorld, general, plans, adas } = setup;
        workspace.linkPreviews = false;
        yield* run(
          world,
          liveWorld,
          Effect.gen(function* () {
            const cache = yield* Cache;
            // #plans opened once, so its run is in the cache.
            yield* (yield* Channels).select(ada.id, setup.engine, plans.id);
            yield* waitForMessages(
              (view) => view.channel?.channelId === plans.id && view.channel.status === "loaded",
            );
            yield* (yield* Channels).select(ada.id, setup.engine, general.id);
            const off = yield* waitForMessages(
              (view) => view.channel?.channelId === general.id && view.channel.status === "loaded",
            );
            assert.isTrue(off.channel?.linkPreviewsOff);
            const plansKey = { accountId: ada.id, workspaceId: setup.engine, channelId: plans.id };
            assert.isDefined(yield* cache.newestMessages(plansKey, 50));
            const before = newestReads(setup, general.id);

            workspace.linkPreviews = true;
            yield* (yield* Workspaces).reload(ada.id);
            const on = yield* waitForMessages(
              (view) =>
                view.channel !== null &&
                view.channel.linkPreviewsOff === undefined &&
                newestReads(setup, general.id) > before &&
                view.channel.status === "loaded",
            );
            assert.deepStrictEqual(cardsOf(on, adas), [ledger.url, fernhill.url]);
            yield* settleALot;
            const plansRun = yield* cache.newestMessages(plansKey, 50);
            assert.strictEqual(plansRun?.messages.length ?? 0, 0);
          }),
        );
      }),
  );

  it.effect("an owner turns it off and on; a member is refused with a notice", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, workspace, liveWorld } = setup;
      yield* run(
        world,
        liveWorld,
        Effect.gen(function* () {
          const workspaces = yield* Workspaces;
          yield* workspaces.setLinkPreviews(ada.id, setup.engine, false);
          assert.isFalse(workspace.linkPreviews);
          const shown = (yield* workspaces.view).accounts[0]?.workspaces.find(
            (candidate) => candidate.id === setup.engine,
          );
          assert.isFalse(shown?.linkPreviews);
          assert.isTrue(
            (yield* waitForMessages((view) => view.channel?.linkPreviewsOff === true)).channel
              ?.linkPreviewsOff,
          );
          workspace.roles.set(ada.id, "member");
          yield* workspaces.setLinkPreviews(ada.id, setup.engine, true);
          assert.isFalse(workspace.linkPreviews);
          assert.strictEqual((yield* workspaces.view).notice, notices.linkPreviewsNotAllowed);
        }),
      );
    }),
  );
});

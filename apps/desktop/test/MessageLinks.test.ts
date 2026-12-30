import { assert, describe, it } from "@effect/vitest";
import { docLinkOf } from "@zeke/shared/docPermalinks";
import { type MessageLinkTarget, messageLinkOf } from "@zeke/shared/messagePermalinks";
import { publicChannelsPath } from "@zeke/shared";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { IpcChannel } from "../src/ipc.ts";
import { Channels } from "../src/main/channels/Channels.ts";
import { PlaceListener } from "../src/main/PlaceListener.ts";
import type { OpenedPlace } from "../src/openedPlace.ts";
import { MessageLinks } from "../src/main/messageLinks/MessageLinks.ts";
import { makeMessageLinksIpcHandlers } from "../src/main/messageLinks/messageLinksIpc.ts";
import { ComposerChoices } from "../src/main/composer/ComposerChoices.ts";
import { Messages, notices } from "../src/main/messages/Messages.ts";
import { Notifications } from "../src/main/notifications/Notifications.ts";
import { openWaitMillis } from "../src/main/notifications/openMessage.ts";
import { makeMessagesIpcHandlers } from "../src/main/messages/messagesIpc.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  holdRequests,
  makeWorld,
  sealForTest,
  serverAddress,
  settle,
  waitForView,
} from "./accountsFakes.ts";
import { installChannelRoutes, makeChannelsWorld, waitForChannels } from "./channelsFakes.ts";
import { liveLayer, makeLiveWorld, waitUntil } from "./liveFakes.ts";
import { installMemberRoutes, makeFakeClipboard, makeMembersWorld } from "./membersFakes.ts";
import { installMessageRoutes, makeMessagesWorld, waitForMessages } from "./messagesFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * Message links in the main process: "Copy link", and a message link
 * clicked in a message, which opens the message in the app. With the fake
 * server and Ada signed in; the Analytical Engine is on screen, and
 * Compilers, which she is in too, has a #plans with Grace's message, a
 * public #lounge and a private #vault she is not in, each with one of
 * Grace's. In the Guesthouse Ada is a guest, beside its public #lobby.
 */
const adaWorld = (options: { readonly graceSignedIn?: boolean } = {}) => {
  const world = makeWorld();
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const messageRoutes = installMessageRoutes(world.server, routes);
  const liveWorld = makeLiveWorld(world);
  const token = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [
      { ...ada, encryptedToken: sealForTest(token) },
      ...(options.graceSignedIn === true
        ? [{ ...grace, encryptedToken: sealForTest(world.server.addSession(grace)) }]
        : []),
    ],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  const compilers = world.server.addWorkspace("Compilers", [
    [grace, "owner"],
    [ada, "member"],
  ]);
  const elsewhere = world.server.addWorkspace("Elsewhere", [[grace, "owner"]]);
  const guesthouse = world.server.addWorkspace("Guesthouse", [
    [grace, "owner"],
    [ada, "guest"],
  ]);
  for (const id of [engine, compilers, elsewhere, guesthouse]) {
    const workspace = world.server.workspaces.find((candidate) => candidate.id === id);
    if (workspace !== undefined) routes.generalOf(workspace);
  }
  const plans = routes.addChannel(compilers, "plans", "private", [ada, grace], grace);
  const secret = routes.addChannel(elsewhere, "secret", "private", [grace], grace);
  const lounge = routes.addChannel(compilers, "lounge", "public", [grace], grace);
  const vault = routes.addChannel(compilers, "vault", "private", [grace], grace);
  const lobby = routes.addChannel(guesthouse, "lobby", "public", [grace], grace);
  const planned = messageRoutes.post(plans, grace, "In plans");
  const hidden = messageRoutes.post(secret, grace, "Not for Ada");
  const lounging = messageRoutes.post(lounge, grace, "In the lounge");
  const vaulted = messageRoutes.post(vault, grace, "In the vault");
  const lobbied = messageRoutes.post(lobby, grace, "In the lobby");
  const clipboard = makeFakeClipboard();
  const places: Array<OpenedPlace> = [];
  return {
    world,
    liveWorld,
    clipboard,
    places,
    engine,
    compilers,
    elsewhere,
    guesthouse,
    plans,
    secret,
    lounge,
    vault,
    lobby,
    planned,
    hidden,
    lounging,
    vaulted,
    lobbied,
  };
};

type Setup = ReturnType<typeof adaWorld>;

const noComposerChoices = Layer.succeed(
  ComposerChoices,
  ComposerChoices.of({
    view: Effect.die("not used"),
    setFormattingShown: () => Effect.void,
    rememberEmoji: () => Effect.void,
    rememberReaction: () => Effect.void,
  }),
);

/** As a click on a link in a message goes: through the window's request (`messagesIpc.ts`). */
const clickLink = (url: string) =>
  Effect.gen(function* () {
    const handlers = yield* makeMessagesIpcHandlers.pipe(Effect.provide(noComposerChoices));
    return yield* handlers[IpcChannel.openMessageLink](url);
  }).pipe(Effect.scoped);

const run = <A, E>(
  setup: Setup,
  use: Effect.Effect<A, E, MessageLinks | Messages | Workspaces | Channels | Notifications>,
  options: { serverAddress: string | undefined } = { serverAddress },
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) =>
      view.accounts.every((account) => account.status !== "loading"),
    );
    yield* waitForChannels((view) => view.workspace?.status === "loaded");
    yield* waitForMessages((view) => view.channel?.status === "loaded");
    return yield* use;
  }).pipe(
    Effect.provide(
      MessageLinks.layer(options).pipe(
        Layer.provide(setup.clipboard.layer),
        Layer.provide(
          Layer.succeed(
            PlaceListener,
            PlaceListener.of({
              opened: (place) => Effect.sync(() => void setup.places.push(place)),
            }),
          ),
        ),
        Layer.provideMerge(
          liveLayer(
            setup.world,
            makeWorkspacesWorld(),
            makeMembersWorld(),
            makeChannelsWorld(),
            makeMessagesWorld(),
            setup.liveWorld,
          ),
        ),
      ),
    ),
  );

describe("Opening a message link", () => {
  it.effect("goes to its workspace and channel, and brings the message into view", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, compilers, plans, planned } = setup;
      yield* run(
        setup,
        Effect.gen(function* () {
          const link = messageLinkOf(serverAddress, {
            workspaceId: compilers,
            channelId: plans.id,
            messageId: planned.id,
          });
          assert.isDefined(link);
          assert.isTrue(yield* (yield* MessageLinks).open(link));
          const view = yield* waitForMessages(
            (current) =>
              current.channel?.channelId === plans.id && current.channel.reveal !== undefined,
          );
          assert.strictEqual(view.channel?.reveal?.messageId, planned.id);
          assert.strictEqual((yield* (yield* Workspaces).view).selected?.workspaceId, compilers);
          assert.isNull(view.notice);
          assert.deepStrictEqual(world.browser.opened, []);
        }),
      );
    }),
  );

  it.effect("views a public channel Ada is not in, and brings the message into view", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, compilers, lounge, lounging } = setup;
      yield* run(
        setup,
        Effect.gen(function* () {
          yield* clickLink(
            messageLinkOf(serverAddress, {
              workspaceId: compilers,
              channelId: lounge.id,
              messageId: lounging.id,
            })!,
          );
          const view = yield* waitForMessages(
            (current) =>
              current.channel?.channelId === lounge.id && current.channel.reveal !== undefined,
          );
          assert.strictEqual(view.channel?.reveal?.messageId, lounging.id);
          assert.isNull(view.notice);
          assert.strictEqual((yield* (yield* Workspaces).view).selected?.workspaceId, compilers);
          // Viewed, not joined.
          assert.isFalse(lounge.members.has(ada.id));
          assert.deepStrictEqual(world.browser.opened, []);
        }),
      );
    }),
  );

  it.effect("says so once for a channel Ada cannot view, and shows nothing of it", () =>
    Effect.gen(function* () {
      const cannotView: ReadonlyArray<(setup: Setup) => MessageLinkTarget> = [
        // A private channel Ada is not in.
        ({ compilers, vault, vaulted }) => ({
          workspaceId: compilers,
          channelId: vault.id,
          messageId: vaulted.id,
        }),
        // No such channel.
        ({ compilers, vaulted }) => ({
          workspaceId: compilers,
          channelId: crypto.randomUUID(),
          messageId: vaulted.id,
        }),
        // A public channel, but Ada is a guest there.
        ({ guesthouse, lobby, lobbied }) => ({
          workspaceId: guesthouse,
          channelId: lobby.id,
          messageId: lobbied.id,
        }),
      ];
      for (const targetOf of cannotView) {
        const setup = adaWorld();
        const target = targetOf(setup);
        yield* run(
          setup,
          Effect.gen(function* () {
            yield* clickLink(messageLinkOf(serverAddress, target)!);
            const view = yield* waitForMessages(
              (current) => current.notice !== null && current.channel?.status === "loaded",
            );
            assert.strictEqual(view.notice, notices.messageLinkNotOpened);
            assert.notStrictEqual(view.channel?.channelId, target.channelId);
            assert.isUndefined(view.channel?.reveal);
            assert.strictEqual(
              (yield* (yield* Workspaces).view).selected?.workspaceId,
              target.workspaceId,
            );
          }),
        );
        assert.deepStrictEqual(setup.world.browser.opened, []);
      }
    }),
  );

  it.effect("says so for a channel Ada cannot view however long the public list takes", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, compilers, vault, vaulted } = setup;
      yield* run(
        setup,
        Effect.gen(function* () {
          const publicList = holdRequests(world, publicChannelsPath(compilers), { count: 1 });
          yield* clickLink(
            messageLinkOf(serverAddress, {
              workspaceId: compilers,
              channelId: vault.id,
              messageId: vaulted.id,
            })!,
          );
          yield* waitUntil("the public list is asked", () => publicList.held() === 1);
          // Past the open's wait, short of the request's own timeout.
          yield* TestClock.adjust(openWaitMillis + 1_000);
          yield* settle;
          assert.isNull((yield* (yield* Messages).view).notice);
          publicList.release();
          const view = yield* waitForMessages((current) => current.notice !== null);
          assert.strictEqual(view.notice, notices.messageLinkNotOpened);
          assert.notStrictEqual(view.channel?.channelId, vault.id);
        }),
      );
    }),
  );

  it.effect("gives way quietly when Ada chooses another channel while it opens", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, compilers, plans, lounge, lounging } = setup;
      yield* run(
        setup,
        Effect.gen(function* () {
          const publicList = holdRequests(world, publicChannelsPath(compilers), { count: 1 });
          yield* clickLink(
            messageLinkOf(serverAddress, {
              workspaceId: compilers,
              channelId: lounge.id,
              messageId: lounging.id,
            })!,
          );
          yield* waitUntil("the public list is asked", () => publicList.held() === 1);
          yield* (yield* Channels).select(ada.id, compilers, plans.id);
          yield* waitForMessages((current) => current.channel?.channelId === plans.id);
          publicList.release();
          yield* waitForChannels((view) => view.workspace?.browse?.status === "loaded");
          for (let index = 0; index < 20; index += 1) {
            yield* settle;
          }
          const view = yield* (yield* Messages).view;
          assert.strictEqual(view.channel?.channelId, plans.id);
          assert.isUndefined(view.channel?.reveal);
          assert.isNull(view.notice);
        }),
      );
    }),
  );

  it.effect(
    "does not let an older unlisted-channel link override a newer link in the same channel",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, compilers, plans, planned, lounge, lounging } = setup;
        yield* run(
          setup,
          Effect.gen(function* () {
            yield* (yield* Workspaces).select(ada.id, compilers);
            yield* waitForChannels(
              (view) =>
                view.workspace?.workspaceId === compilers && view.workspace.status === "loaded",
            );
            yield* (yield* Channels).select(ada.id, compilers, plans.id);
            yield* waitForMessages((current) => current.channel?.channelId === plans.id);

            const publicList = holdRequests(world, publicChannelsPath(compilers), { count: 1 });
            yield* clickLink(
              messageLinkOf(serverAddress, {
                workspaceId: compilers,
                channelId: lounge.id,
                messageId: lounging.id,
              })!,
            );
            yield* waitUntil("the public list is asked", () => publicList.held() === 1);

            // Newer link opens a message in the channel already on screen (#plans).
            yield* clickLink(
              messageLinkOf(serverAddress, {
                workspaceId: compilers,
                channelId: plans.id,
                messageId: planned.id,
              })!,
            );
            yield* waitForMessages((current) => current.channel?.reveal?.messageId === planned.id);

            publicList.release();
            yield* waitForChannels((view) => view.workspace?.browse?.status === "loaded");
            for (let index = 0; index < 20; index += 1) {
              yield* settle;
            }
            const view = yield* (yield* Messages).view;
            assert.strictEqual(view.channel?.channelId, plans.id);
            assert.strictEqual(view.channel?.reveal?.messageId, planned.id);
            assert.isNull(view.notice);
          }),
        );
      }),
  );

  it.effect(
    "does not let an older unlisted-channel link override a newer notification in the same channel",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const { world, compilers, plans, planned, lounge, lounging } = setup;
        yield* run(
          setup,
          Effect.gen(function* () {
            yield* (yield* Workspaces).select(ada.id, compilers);
            yield* waitForChannels(
              (view) =>
                view.workspace?.workspaceId === compilers && view.workspace.status === "loaded",
            );
            yield* (yield* Channels).select(ada.id, compilers, plans.id);
            yield* waitForMessages((current) => current.channel?.channelId === plans.id);

            const publicList = holdRequests(world, publicChannelsPath(compilers), { count: 1 });
            yield* clickLink(
              messageLinkOf(serverAddress, {
                workspaceId: compilers,
                channelId: lounge.id,
                messageId: lounging.id,
              })!,
            );
            yield* waitUntil("the public list is asked", () => publicList.held() === 1);

            // Newer notification opens a message in the channel already on screen (#plans).
            const outcome = yield* (yield* Notifications).openMessage({
              key: { accountId: ada.id, workspaceId: compilers, channelId: plans.id },
              messageId: planned.id,
              threadParentId: null,
            });
            assert.strictEqual(outcome.kind, "opened");
            yield* waitForMessages((current) => current.channel?.reveal?.messageId === planned.id);

            publicList.release();
            yield* waitForChannels((view) => view.workspace?.browse?.status === "loaded");
            for (let index = 0; index < 20; index += 1) {
              yield* settle;
            }
            const view = yield* (yield* Messages).view;
            assert.strictEqual(view.channel?.channelId, plans.id);
            assert.strictEqual(view.channel?.reveal?.messageId, planned.id);
            assert.isNull(view.notice);
          }),
        );
      }),
  );

  it.effect("opens nothing in a workspace Ada is not in, and says so once", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, engine, elsewhere, secret, hidden } = setup;
      yield* run(
        setup,
        Effect.gen(function* () {
          const messages = yield* Messages;
          const before = (yield* messages.view).channel?.channelId;
          yield* clickLink(
            messageLinkOf(serverAddress, {
              workspaceId: elsewhere,
              channelId: secret.id,
              messageId: hidden.id,
            })!,
          );
          const view = yield* waitForMessages((current) => current.notice !== null);
          assert.strictEqual(view.notice, notices.messageLinkNotOpened);
          assert.strictEqual(view.channel?.channelId, before);
          assert.strictEqual((yield* (yield* Workspaces).view).selected?.workspaceId, engine);
          assert.deepStrictEqual(world.browser.opened, []);
        }),
      );
    }),
  );

  it.effect("names another account as a place it may be, when one is signed in", () =>
    Effect.gen(function* () {
      const setup = adaWorld({ graceSignedIn: true });
      const { world, engine, elsewhere, secret, hidden } = setup;
      yield* run(
        setup,
        Effect.gen(function* () {
          yield* clickLink(
            messageLinkOf(serverAddress, {
              workspaceId: elsewhere,
              channelId: secret.id,
              messageId: hidden.id,
            })!,
          );
          const view = yield* waitForMessages((current) => current.notice !== null);
          assert.strictEqual(view.notice, notices.messageLinkNotOpenedAccounts);
          assert.strictEqual((yield* (yield* Workspaces).view).selected?.workspaceId, engine);
          assert.deepStrictEqual(world.browser.opened, []);
        }),
      );
    }),
  );

  it.effect("leaves other links, and look-alikes, to the browser", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, compilers, plans, planned } = setup;
      const path = `/workspaces/${compilers}/channels/${plans.id}/messages/${planned.id}`;
      const others = [
        `https://work.example${path}`,
        `${serverAddress}${path}?x=1`,
        `${serverAddress}${path}#top`,
        `${serverAddress}/workspaces/${compilers}/channels/${plans.id}/messages/not-a-uuid`,
        "https://example.com/page",
      ];
      yield* run(
        setup,
        Effect.gen(function* () {
          const messages = yield* Messages;
          for (const url of others) yield* clickLink(url);
          yield* waitUntil("all opened", () => world.browser.opened.length === others.length);
          assert.isUndefined((yield* messages.view).channel?.reveal);
        }),
      );
      assert.deepStrictEqual(world.browser.opened, others);
    }),
  );

  it.effect("takes no link at all when the run talks to no server", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { compilers, plans, planned } = setup;
      const links = yield* run(
        setup,
        Effect.gen(function* () {
          const messageLinks = yield* MessageLinks;
          return {
            opened: yield* messageLinks.open(
              `${serverAddress}/workspaces/${compilers}/channels/${plans.id}/messages/${planned.id}`,
            ),
            copied: yield* messageLinks.copy({
              workspaceId: compilers,
              channelId: plans.id,
              messageId: planned.id,
            }),
          };
        }),
        { serverAddress: undefined },
      );
      assert.deepStrictEqual(links, { opened: false, copied: false });
      assert.deepStrictEqual(setup.clipboard.copied, []);
    }),
  );
});

describe("Opening a doc's link", () => {
  const docId = "d0c00000-0000-4000-8000-000000000001";

  it.effect("shows the doc in the app, first going to its workspace, never in a browser", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { world, compilers, engine, places } = setup;
      yield* run(
        setup,
        Effect.gen(function* () {
          yield* clickLink(docLinkOf(serverAddress, { workspaceId: engine, docId })!);
          yield* clickLink(docLinkOf(serverAddress, { workspaceId: compilers, docId })!);
          assert.strictEqual((yield* (yield* Workspaces).view).selected?.workspaceId, compilers);
          assert.isNull((yield* (yield* Messages).view).notice);
        }),
      );
      const place = { kind: "doc", docId } as const;
      assert.deepStrictEqual(places, [
        { accountId: ada.id, workspaceId: engine, place },
        { accountId: ada.id, workspaceId: compilers, place },
      ]);
      assert.deepStrictEqual(world.browser.opened, []);
    }),
  );

  it.effect("shows nothing of a workspace Ada is not in, and leaves look-alikes alone", () =>
    Effect.gen(function* () {
      for (const graceSignedIn of [false, true]) {
        const setup = adaWorld({ graceSignedIn });
        const { world, elsewhere, compilers, engine, places } = setup;
        const link = docLinkOf(serverAddress, { workspaceId: compilers, docId })!;
        const lookAlike = link.replace(serverAddress, "https://zeke.example.com");
        yield* run(
          setup,
          Effect.gen(function* () {
            yield* clickLink(docLinkOf(serverAddress, { workspaceId: elsewhere, docId })!);
            assert.strictEqual(
              (yield* (yield* Messages).view).notice,
              graceSignedIn ? notices.docLinkNotOpenedAccounts : notices.docLinkNotOpened,
            );
            assert.strictEqual((yield* (yield* Workspaces).view).selected?.workspaceId, engine);
            assert.deepStrictEqual(world.browser.opened, []);
            yield* clickLink(lookAlike);
            yield* waitUntil("the look-alike opened", () => world.browser.opened.length === 1);
          }),
        );
        assert.deepStrictEqual(world.browser.opened, [lookAlike]);
        assert.deepStrictEqual(places, []);
      }
    }),
  );
});

describe("Copy link", () => {
  it.effect("puts the message's link on the clipboard, and refuses ids that are not valid", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const { clipboard, compilers, plans, planned } = setup;
      const answers = yield* run(
        setup,
        Effect.gen(function* () {
          const handlers = yield* makeMessageLinksIpcHandlers;
          const copy = handlers[IpcChannel.copyMessageLink];
          const target = { workspaceId: compilers, channelId: plans.id, messageId: planned.id };
          const copied = yield* copy(target);
          const refused = [
            yield* copy(undefined),
            yield* copy({ ...target, messageId: "not-a-uuid" }),
            yield* copy({ workspaceId: compilers, channelId: plans.id }),
          ];
          clipboard.fail = true;
          const failed = yield* copy(target);
          return { copied, refused, failed };
        }),
      );
      assert.deepStrictEqual(answers, {
        copied: true,
        refused: [false, false, false],
        failed: false,
      });
      assert.deepStrictEqual(clipboard.copied, [
        `${serverAddress}/workspaces/${compilers}/channels/${plans.id}/messages/${planned.id}`,
      ]);
    }),
  );
});

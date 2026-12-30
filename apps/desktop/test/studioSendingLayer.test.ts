import { assert, describe, it } from "@effect/vitest";
import {
  channelCompaniesPath,
  Message,
  type OpenedPlace,
  sentMessagePath,
  type StudioScope,
} from "@zeke/shared";
import { defaultNotificationSettings } from "@zeke/shared/notifySettings";
import { Effect, Layer, Schema } from "effect";
import { Notifications } from "../src/main/notifications/Notifications.ts";
import { NotificationSettings } from "../src/main/notificationSettings/NotificationSettings.ts";
import { PlaceListener } from "../src/main/PlaceListener.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { StudioNotices, StudioSending } from "../src/main/studio/StudioSending.ts";
import { studioNoticesLayer, studioSendingLayer } from "../src/main/studio/studioSendingLayer.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import { ada, accountsLayer, grace, scheme, waitForView } from "./accountsFakes.ts";
import { installChannelRoutes } from "./channelsFakes.ts";
import { makeFakeNotifier } from "./liveFakes.ts";
import { installMessageRoutes } from "./messagesFakes.ts";
import { adaWorld } from "./spacesWorld.ts";
import { serverAddressOf } from "./workspacesFakes.ts";

/** What an agent's message is sent and told of by: the app's own server calls and notifications. */

const makeSetup = () => {
  const base = adaWorld();
  const { server } = base.world;
  const channels = installChannelRoutes(server);
  const messages = installMessageRoutes(server, channels);
  const { engine } = base;
  return {
    ...base,
    channels,
    messages,
    launch: channels.addChannel(engine, "launch", "public", [ada, grace]),
    hidden: channels.addChannel(engine, "board-only", "private", [grace]),
    scope: { accountId: ada.id, workspaceId: engine } satisfies StudioScope,
  };
};
type Setup = ReturnType<typeof makeSetup>;

const withSending = <A, E>(
  setup: Setup,
  use: (sending: StudioSending["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every(({ status }) => status === "signed-in"));
    return yield* use(yield* StudioSending);
  }).pipe(
    Effect.provide(
      studioSendingLayer.pipe(
        Layer.provide(
          ServerApi.layer({
            serverAddress: serverAddressOf(),
            scheme,
            fetch: setup.world.server.fetch,
          }),
        ),
        Layer.provideMerge(accountsLayer(setup.world)),
      ),
    ),
  );

const outgoing = (channelId: string, clientMessageId: string) => ({
  channelId,
  clientMessageId,
  text: "We ship on Friday.",
  parentMessageId: null,
  alsoInChannel: false,
  sentByAgent: "Claude Code",
});

/** Answers `path` with what `answer` holds then, unless the server is down. */
const answerAt = ({ world: { server } }: Setup, path: string, answer: () => unknown) => {
  const answering = server.answer;
  server.answer = (input, init) =>
    new URL(input instanceof Request ? input.url : input).pathname === path &&
    server.mode !== "down"
      ? Promise.resolve(Response.json(answer()))
      : answering(input, init);
};

describe("sending for an agent", () => {
  it.live("saves one message with the agent's name, however often it is tried", () => {
    const setup = makeSetup();
    const { launch, messages, scope } = setup;
    const parent = messages.post(launch, grace, "When do we ship?");
    return withSending(setup, (sending) =>
      Effect.gen(function* () {
        const message = outgoing(launch.id, crypto.randomUUID());
        const first = yield* sending.send(scope, message);
        const again = yield* sending.send(scope, message);
        assert.strictEqual(first.sentByAgent, "Claude Code");
        assert.strictEqual(again.id, first.id);
        const reply = yield* sending.send(scope, {
          ...outgoing(launch.id, crypto.randomUUID()),
          parentMessageId: parent.id,
        });
        assert.strictEqual(reply.reply?.parentMessageId, parent.id);
        assert.isTrue((yield* sending.channels(scope)).channels.some(({ id }) => id === launch.id));
      }),
    );
  });

  it.live("says the same of a place that is gone and one the person is not in", () => {
    const setup = makeSetup();
    const { hidden, scope } = setup;
    return withSending(setup, (sending) =>
      Effect.gen(function* () {
        const refusals = yield* Effect.forEach([hidden.id, crypto.randomUUID()], (channelId) =>
          sending.send(scope, outgoing(channelId, crypto.randomUUID())).pipe(Effect.flip),
        );
        for (const refusal of refusals) {
          assert.strictEqual(refusal.reason, "refused");
          assert.strictEqual(refusal.message, "You can’t post there.");
        }
      }),
    );
  });

  it.live("finds a message that arrived, and fails when nobody can say", () => {
    const setup = makeSetup();
    const { launch, scope } = setup;
    const asked = outgoing(launch.id, crypto.randomUUID());
    let message: unknown = null;
    answerAt(setup, sentMessagePath(scope.workspaceId, launch.id, asked.clientMessageId), () => ({
      _tag: "SentMessageFound",
      message,
    }));
    return withSending(setup, (sending) =>
      Effect.gen(function* () {
        const find = sending.findSent(scope, launch.id, asked.clientMessageId);
        assert.isNull(yield* find);
        const sent = yield* sending.send(scope, asked);
        message = Schema.encodeSync(Message)(sent);
        assert.strictEqual((yield* find)?.id, sent.id);
        setup.world.server.mode = "down";
        assert.strictEqual((yield* Effect.flip(find)).reason, "unknown");
      }),
    );
  });

  it.live("never calls companies nobody could read none", () => {
    const setup = makeSetup();
    const { launch, scope } = setup;
    answerAt(setup, channelCompaniesPath(scope.workspaceId, launch.id), () => ({
      _tag: "ChannelCompanies",
      companies: ["Northwind"],
      hasUnnamed: true,
      sharedChangedAt: "2026-01-02T10:24:00.000Z",
    }));
    return withSending(setup, (sending) =>
      Effect.gen(function* () {
        const companies = sending.companiesIn(scope, launch.id);
        setup.world.server.mode = "down";
        assert.strictEqual((yield* Effect.flip(companies)).reason, "unknown");
        setup.world.server.mode = "up";
        assert.deepStrictEqual(yield* companies, {
          companies: ["Northwind", null],
          changedAt: "2026-01-02T10:24:00.000Z",
        });
      }),
    );
  });

  it.live("asks nothing of the server for an account that is not signed in here", () => {
    const setup = makeSetup();
    return withSending(setup, (sending) =>
      Effect.gen(function* () {
        const failure = yield* sending
          .send(
            { ...setup.scope, accountId: grace.id },
            outgoing(setup.launch.id, crypto.randomUUID()),
          )
          .pipe(Effect.flip);
        assert.strictEqual(failure.reason, "signed_out");
      }),
    );
  });
});

const scope: StudioScope = { accountId: "a", workspaceId: "w" };

const withNotices = <A, E>(
  options: {
    readonly showMessage?: boolean;
    readonly playSound?: boolean;
    readonly pausedUntil?: string | null;
    readonly activeAccountId?: string;
  },
  use: (desk: {
    readonly notices: StudioNotices["Service"];
    readonly notifier: ReturnType<typeof makeFakeNotifier>;
    readonly places: Array<OpenedPlace>;
    readonly messages: Array<unknown>;
  }) => Effect.Effect<A, E>,
) => {
  const notifier = makeFakeNotifier();
  const places: Array<OpenedPlace> = [];
  const messages: Array<unknown> = [];
  const {
    showMessage = true,
    playSound = true,
    pausedUntil = null,
    activeAccountId = "a",
  } = options;
  return Effect.gen(function* () {
    return yield* use({ notices: yield* StudioNotices, notifier, places, messages });
  }).pipe(
    Effect.provide(
      studioNoticesLayer.pipe(
        Layer.provide([
          notifier.layer,
          Layer.mock(NotificationSettings, {
            settingsOf: () =>
              Effect.succeed({
                ...defaultNotificationSettings,
                showMessage,
                playSound,
                pausedUntil,
              }),
          }),
          Layer.mock(Notifications, {
            openMessage: (target) =>
              Effect.sync(() => {
                messages.push(target);
                return { kind: "opened" as const };
              }),
          }),
          Layer.mock(Workspaces, {
            view: Effect.succeed({
              _tag: "WorkspacesView" as const,
              activeAccountId,
              accounts: [{ accountId: activeAccountId, status: "loaded" as const, workspaces: [] }],
              selected: { accountId: activeAccountId, workspaceId: "w" },
              notice: null,
            }),
            select: () => Effect.void,
          }),
          Layer.succeed(PlaceListener, {
            opened: (place) =>
              Effect.sync(() => {
                places.push(place);
              }),
          }),
        ]),
      ),
    ),
  );
};

const notice = {
  id: "agent-message:1",
  title: "Claude Code wants to send a message",
  subtitle: "# launch",
  text: "We ship on Friday.",
  target: { kind: "thread", chatId: "chat" },
} as const;

describe("telling the person of an agent's message", () => {
  it.effect("shows it, and a press opens the thread that asks", () =>
    withNotices({}, ({ notices, notifier, places }) =>
      Effect.gen(function* () {
        yield* notices.show(scope, notice);
        assert.lengthOf(notifier.shown, 1);
        assert.deepInclude(notifier.shown[0], {
          title: notice.title,
          subtitle: "# launch",
          body: "We ship on Friday.",
          silent: false,
          id: notice.id,
        });
        yield* notifier.shown[0]!.click;
        assert.strictEqual(notifier.state.broughtForward, 1);
        assert.deepStrictEqual(places, [{ ...scope, place: { kind: "thread", chatId: "chat" } }]);
      }),
    ),
  );

  it.effect("opens the message that was sent, in its thread", () =>
    withNotices({}, ({ notices, notifier, messages }) =>
      Effect.gen(function* () {
        yield* notices.show(scope, {
          ...notice,
          target: { kind: "message", channelId: "c", messageId: "m", threadParentId: "p" },
        });
        yield* notifier.shown[0]!.click;
        assert.deepStrictEqual(messages, [
          { key: { ...scope, channelId: "c" }, messageId: "m", threadParentId: "p" },
        ]);
      }),
    ),
  );

  it.effect("keeps the words and the sound to itself when the settings say so", () =>
    withNotices({ showMessage: false, playSound: false }, ({ notices, notifier }) =>
      Effect.gen(function* () {
        yield* notices.show(scope, notice);
        assert.deepInclude(notifier.shown[0], { body: "", silent: true });
      }),
    ),
  );

  it.effect.each([
    ["while notifications are paused", { pausedUntil: "9999-01-01T00:00:00.000Z" }],
    ["for an account that is not the one in use", { activeAccountId: "b" }],
  ] as const)("shows nothing %s", ([, options]) =>
    withNotices(options, ({ notices, notifier }) =>
      Effect.gen(function* () {
        yield* notices.show(scope, notice);
        assert.deepStrictEqual(notifier.shown, []);
      }),
    ),
  );
});

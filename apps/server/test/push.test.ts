import { assert, describe, it } from "@effect/vitest";
import { findWorkspaceMember, startConversation } from "@zeke/db";
import { pushDevicesForTests } from "@zeke/db/testing";
import {
  AppBadge,
  appBadgePath,
  ChannelList,
  channelMessagesPath,
  InvalidWorkspaceRequest,
  MessageSent,
  messageReactionPath,
  mobileBundleId,
  mobileDevelopmentBundleId,
  notificationSettingsPath,
  NotSignedIn,
  PushDeviceRegistered,
  pushDevicesPath,
  PushDeviceUnregistered,
  SignInUnavailable,
  workspaceChannelsPath,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { personToken } from "@zeke/shared/mentionTokens";
import { Effect, Logger, Schema } from "effect";
import { Auth } from "../src/Auth.ts";
import { makeApnsClient } from "../src/push/apnsClient.ts";
import type { PushJob } from "../src/push/pushJobs.ts";
import { pushQueueMaxBatchMessages, sendPushRetries } from "../src/push/pushQueue.ts";
import { makePushDelivery } from "../src/push/pushService.ts";
import { makeTestApnsSetUp, newApnsToken, requestJsonOf, requestUrlOf } from "./apnsTestKeys.ts";
import { fakeSignedInAuth, makeTestFetch, type TestSession } from "./testBetterAuth.ts";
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
 * Mobile pushes against the real local Postgres with real Better Auth
 * sessions (see `testRoutes.ts`): the device routes, the jobs the writes
 * queue, and the queue's consumer with a fake APNs. The team: Ada owns
 * it, Grace is an admin, Linus a member, Mary a guest, Eve outside it.
 */

const iosDevice = (
  token: string,
  environment: "production" | "sandbox" = "production",
  bundleId: string = mobileBundleId,
) => ({
  platform: "ios",
  token,
  environment,
  bundleId,
});

const register = (team: Team, session: TestSession, body: unknown) =>
  team.fetch(pushDevicesPath, jsonRequest("POST", session.token, body));

const unregister = (team: Team, session: TestSession, body: unknown) =>
  team.fetch(pushDevicesPath, jsonRequest("DELETE", session.token, body));

/** Registers a new device for `session` through the route; answers its token. */
const registerNew = (team: Team, session: TestSession) =>
  Effect.gen(function* () {
    const token = newApnsToken();
    yield* expectJson(yield* register(team, session, iosDevice(token)), 200, PushDeviceRegistered);
    return token;
  });

const devicesOf = (team: Team, session: TestSession) =>
  onDatabase(team.database, pushDevicesForTests(session.user.id));

const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.ada.token),
    });
    const list = yield* expectJson(response, 200, ChannelList);
    return list.channels.find((channel) => channel.isGeneral)?.id ?? "";
  });

const send = (
  team: Team,
  session: TestSession,
  channelId: string,
  text: string,
  options: { readonly parentMessageId?: string; readonly clientMessageId?: string } = {},
) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(
      channelMessagesPath(team.workspaceId, channelId),
      jsonRequest("POST", session.token, {
        clientMessageId: options.clientMessageId ?? crypto.randomUUID(),
        text,
        ...(options.parentMessageId === undefined
          ? {}
          : { parentMessageId: options.parentMessageId }),
      }),
    );
    return (yield* expectJson(response, 200, MessageSent)).message.id;
  });

const react = (
  team: Team,
  session: TestSession,
  channelId: string,
  messageId: string,
  emoji: string,
  on = true,
) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(
      messageReactionPath(team.workspaceId, channelId, messageId, emoji),
      { method: on ? "PUT" : "DELETE", headers: jsonHeaders(session.token) },
    );
    assert.strictEqual(response.status, 200);
  });

const saveSettings = (team: Team, session: TestSession, values: Record<string, unknown>) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(
      notificationSettingsPath,
      jsonRequest("PUT", session.token, {
        notifyAbout: "direct-and-mentions",
        showMessage: true,
        playSound: true,
        notifyReactions: true,
        pausedUntil: null,
        ...values,
      }),
    );
    assert.strictEqual(response.status, 200);
  });

/** The JSON body APNs gets, as this server writes it. */
const ApnsBody = Schema.Struct({
  aps: Schema.Struct({
    alert: Schema.Struct({
      title: Schema.String,
      subtitle: Schema.String,
      body: Schema.optionalKey(Schema.String),
    }),
    "thread-id": Schema.String,
    badge: Schema.Number,
    sound: Schema.optionalKey(Schema.String),
  }),
  workspaceId: Schema.String,
  channelId: Schema.String,
  messageId: Schema.String,
  parentMessageId: Schema.optionalKey(Schema.String),
});

const decodeApnsBody = Schema.decodeUnknownSync(ApnsBody);

interface ApnsRequest {
  readonly url: string;
  readonly token: string;
  readonly topic: string | null;
  readonly body: typeof ApnsBody.Type;
}

/**
 * The push queue's consumer over the team's database and rooms, with a
 * fake APNs that answers each token by `answer` (200 by default), and
 * `deliverQueued` to hand it every job queued so far.
 */
const makeConsumer = (
  team: Team,
  options: {
    readonly answer?: (token: string) => Response;
    readonly apnsSetUp?: boolean;
    readonly bundleId?: string;
    readonly failRetryHandoff?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const { setUp } = yield* makeTestApnsSetUp(
      options.bundleId === undefined ? {} : { bundleId: options.bundleId },
    );
    const requests: Array<ApnsRequest> = [];
    const logLines: Array<string> = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrlOf(input);
      const token = url.split("/").at(-1) ?? "";
      requests.push({
        url,
        token,
        topic: new Headers(init?.headers).get("apns-topic"),
        body: decodeApnsBody(requestJsonOf(init)),
      });
      return options.answer?.(token) ?? new Response(null);
    };
    const delivery = makePushDelivery({
      run: (query) => onDatabase(team.database, query),
      apns:
        options.apnsSetUp === false
          ? undefined
          : makeApnsClient(setUp, { fetch, tokens: new Map() }),
      enqueueRetries:
        options.failRetryHandoff === true
          ? () => Effect.succeed(false)
          : team.pushWork.work.enqueueRetries,
    });
    const collect = Logger.make((logOptions) => {
      logLines.push(JSON.stringify(Logger.formatStructured.log(logOptions)));
    });
    const deliverQueued = Effect.suspend(() =>
      Effect.forEach(team.pushJobs.splice(0), (job: PushJob) => delivery.deliver(job)),
    ).pipe(Effect.provide(Logger.layer([collect])));
    return { requests, logLines, deliverQueued };
  });

describe("POST and DELETE /api/push/devices", () => {
  it.live(
    "registers the signed-in person's device in lowercase, never a body's user, and moves it between accounts",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const token = newApnsToken().toUpperCase();
          const answer = yield* expectJson(
            yield* register(team, team.linus, {
              ...iosDevice(token),
              userId: team.ada.user.id,
            }),
            200,
            PushDeviceRegistered,
          );
          assert.deepStrictEqual(answer, { _tag: "PushDeviceRegistered" });
          const [device] = yield* devicesOf(team, team.linus);
          assert.deepStrictEqual(device === undefined ? undefined : { ...device, id: "" }, {
            id: "",
            platform: "ios",
            token: token.toLowerCase(),
            environment: "production",
            bundleId: mobileBundleId,
          });
          assert.deepStrictEqual(yield* devicesOf(team, team.ada), []);

          // Grace signs in on Linus's phone: the token is hers now.
          yield* expectJson(
            yield* register(team, team.grace, iosDevice(token.toLowerCase())),
            200,
            PushDeviceRegistered,
          );
          assert.deepStrictEqual(yield* devicesOf(team, team.linus), []);
          assert.strictEqual((yield* devicesOf(team, team.grace)).length, 1);
        }),
      ),
    timeout,
  );

  it.live("takes a development build's device, keeping its bundle ID", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const token = newApnsToken();
        yield* expectJson(
          yield* register(team, team.linus, iosDevice(token, "sandbox", mobileDevelopmentBundleId)),
          200,
          PushDeviceRegistered,
        );
        assert.deepStrictEqual(
          (yield* devicesOf(team, team.linus)).map(({ environment, bundleId }) => ({
            environment,
            bundleId,
          })),
          [{ environment: "sandbox", bundleId: mobileDevelopmentBundleId }],
        );
      }),
    ),
  );

  it.live("refuses anything but an APNs token of the app's own bundle", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const token = newApnsToken();
        const refused = [
          { ...iosDevice(token), token: "z".repeat(64) },
          { ...iosDevice(token), token: token.slice(1) },
          { ...iosDevice(token), token: "a".repeat(201) },
          { ...iosDevice(token), environment: "staging" },
          { ...iosDevice(token), bundleId: "com.example.other" },
          { ...iosDevice(token), bundleId: `${mobileDevelopmentBundleId}.other` },
          { ...iosDevice(token), platform: "android" },
          { token, environment: "production", bundleId: mobileBundleId },
        ];
        for (const body of refused) {
          yield* expectJson(yield* register(team, team.linus, body), 400, InvalidWorkspaceRequest);
        }
        // Not JSON, or not said to be.
        yield* expectJson(
          yield* team.fetch(pushDevicesPath, {
            method: "POST",
            headers: bearer(team.linus.token),
            body: JSON.stringify(iosDevice(token)),
          }),
          400,
          InvalidWorkspaceRequest,
        );
        yield* expectJson(
          yield* team.fetch(pushDevicesPath, {
            method: "POST",
            headers: jsonHeaders(team.linus.token),
            body: "{",
          }),
          400,
          InvalidWorkspaceRequest,
        );
        assert.deepStrictEqual(yield* devicesOf(team, team.linus), []);
      }),
    ),
  );

  it.live("removes only the person's own device, answering alike either way", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const token = yield* registerNew(team, team.linus);
        const body = { platform: "ios", token: token.toUpperCase(), environment: "production" };
        const byGrace = yield* expectJson(
          yield* unregister(team, team.grace, body),
          200,
          PushDeviceUnregistered,
        );
        assert.deepStrictEqual(byGrace, { _tag: "PushDeviceUnregistered" });
        assert.strictEqual((yield* devicesOf(team, team.linus)).length, 1);
        yield* expectJson(yield* unregister(team, team.linus, body), 200, PushDeviceUnregistered);
        assert.deepStrictEqual(yield* devicesOf(team, team.linus), []);
        yield* expectJson(
          yield* unregister(team, team.linus, { ...body, token: "nope" }),
          400,
          InvalidWorkspaceRequest,
        );
      }),
    ),
  );

  it.live("needs sign-in, answers 503 when it cannot be checked, and has no other method", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const body = JSON.stringify(iosDevice(newApnsToken()));
        yield* expectJson(
          yield* team.fetch(pushDevicesPath, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
          }),
          401,
          NotSignedIn,
        );
        const noSignIn = makeTestFetch(Auth.unavailable);
        yield* expectJson(
          yield* noSignIn(pushDevicesPath, { method: "POST", headers: jsonHeaders("t"), body }),
          503,
          SignInUnavailable,
        );
        const noDatabase = makeTestFetch(fakeSignedInAuth);
        yield* expectJson(
          yield* noDatabase(pushDevicesPath, { method: "POST", headers: jsonHeaders("t"), body }),
          503,
          WorkspacesUnavailable,
        );
        const get = yield* team.fetch(pushDevicesPath, { headers: bearer(team.linus.token) });
        assert.strictEqual(get.status, 404);
        yield* bodyText(get);
      }),
    ),
  );
});

describe("GET /api/push/badge", () => {
  it.live("answers the signed-in person's own app badge, and needs sign-in", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const general = yield* generalOf(team);
        const badgeOf = (session: TestSession) =>
          Effect.flatMap(team.fetch(appBadgePath, { headers: bearer(session.token) }), (response) =>
            expectJson(response, 200, AppBadge),
          );
        assert.deepStrictEqual(yield* badgeOf(team.linus), { _tag: "AppBadge", count: 0 });
        yield* send(team, team.ada, general, `${personToken(team.linus.user.id)} look`);
        assert.deepStrictEqual(yield* badgeOf(team.linus), { _tag: "AppBadge", count: 1 });
        // The mention is Linus's alone.
        assert.deepStrictEqual(yield* badgeOf(team.grace), { _tag: "AppBadge", count: 0 });

        yield* expectJson(yield* team.fetch(appBadgePath), 401, NotSignedIn);
        const noDatabase = makeTestFetch(fakeSignedInAuth);
        yield* expectJson(
          yield* noDatabase(appBadgePath, { headers: bearer("t") }),
          503,
          WorkspacesUnavailable,
        );
        const put = yield* team.fetch(appBadgePath, {
          method: "PUT",
          headers: bearer(team.linus.token),
        });
        assert.strictEqual(put.status, 404);
        yield* bodyText(put);
      }),
    ),
  );
});

describe("the jobs the writes queue, and what the consumer sends", () => {
  it.live(
    "a mention, a direct message and a thread reply push to the people the rules pick",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const adaToken = yield* registerNew(team, team.ada);
          const graceToken = yield* registerNew(team, team.grace);
          const linusToken = yield* registerNew(team, team.linus);
          const consumer = yield* makeConsumer(team);

          const mention = yield* send(
            team,
            team.ada,
            general,
            `ship it ${personToken(team.linus.user.id)}`,
          );
          assert.deepStrictEqual(team.pushJobs, [
            {
              kind: "message",
              workspaceId: team.workspaceId,
              channelId: general,
              messageId: mention,
            },
          ]);
          assert.deepStrictEqual(yield* consumer.deliverQueued, [{ retryInSeconds: null }]);
          // Grace, on the defaults, is not mentioned; Ada wrote it.
          assert.deepStrictEqual(
            consumer.requests.map((request) => request.token),
            [linusToken],
          );
          assert.deepStrictEqual(consumer.requests[0]?.body, {
            aps: {
              alert: { title: "Ada in # general", subtitle: "Team", body: "ship it @Linus" },
              "thread-id": general,
              // Linus's app badge: this one unread mention.
              badge: 1,
              sound: "default",
            },
            workspaceId: team.workspaceId,
            channelId: general,
            messageId: mention,
          });
          consumer.requests.splice(0);

          const pair = yield* onDatabase(
            team.database,
            Effect.gen(function* () {
              const member = yield* findWorkspaceMember({
                workspaceId: team.workspaceId,
                userId: team.ada.user.id,
              });
              return (yield* startConversation(member, [team.grace.user.id])).conversation.id;
            }),
          );
          const direct = yield* send(team, team.ada, pair, "lunch?");
          yield* consumer.deliverQueued;
          assert.deepStrictEqual(
            consumer.requests.map((request) => [request.token, request.body.aps.alert]),
            [[graceToken, { title: "Ada", subtitle: "Team", body: "lunch?" }]],
          );
          assert.strictEqual(consumer.requests[0]?.body.messageId, direct);
          // Grace's badge counts the direct message; Ada's mention of Linus is not hers.
          assert.strictEqual(consumer.requests[0]?.body.aps.badge, 1);
          consumer.requests.splice(0);

          const reply = yield* send(
            team,
            team.grace,
            general,
            `${personToken(team.ada.user.id)} on it`,
            { parentMessageId: mention },
          );
          yield* consumer.deliverQueued;
          assert.deepStrictEqual(
            consumer.requests.map((request) => request.token),
            [adaToken],
          );
          assert.strictEqual(consumer.requests[0]?.body.messageId, reply);
          assert.strictEqual(consumer.requests[0]?.body.parentMessageId, mention);
          // A mention in a plain reply counts, as on the desktop Dock.
          assert.strictEqual(consumer.requests[0]?.body.aps.badge, 1);
          consumer.requests.splice(0);

          // A client's retry of an older message queues nothing again.
          const clientMessageId = crypto.randomUUID();
          yield* send(team, team.ada, general, "first", { clientMessageId });
          yield* send(team, team.ada, general, "second");
          team.pushJobs.splice(0);
          yield* send(team, team.ada, general, "first", { clientMessageId });
          assert.deepStrictEqual(team.pushJobs, []);
        }),
      ),
    timeout,
  );

  it.live(
    "a reaction someone else adds pushes to the author; one taken back or the author's own does not",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const adaToken = yield* registerNew(team, team.ada);
          const consumer = yield* makeConsumer(team);
          const messageId = yield* send(team, team.ada, general, "shipped the release");
          team.pushJobs.splice(0);

          yield* react(team, team.linus, general, messageId, "👍");
          assert.deepStrictEqual(team.pushJobs, [
            {
              kind: "reaction",
              workspaceId: team.workspaceId,
              channelId: general,
              messageId,
              reactorUserId: team.linus.user.id,
              emoji: "👍",
            },
          ]);
          yield* consumer.deliverQueued;
          assert.deepStrictEqual(
            consumer.requests.map((request) => [request.token, request.body.aps.alert]),
            [
              [
                adaToken,
                {
                  title: "Linus reacted 👍 in # general",
                  subtitle: "Team",
                  body: "To your message: shipped the release",
                },
              ],
            ],
          );
          consumer.requests.splice(0);

          yield* react(team, team.linus, general, messageId, "👍", false);
          yield* react(team, team.ada, general, messageId, "🎉");
          assert.deepStrictEqual(team.pushJobs, []);

          // With "Show the message" off, the reaction's push has no body at all.
          yield* saveSettings(team, team.ada, { showMessage: false, playSound: false });
          yield* react(team, team.grace, general, messageId, "🚀");
          const { logLines } = consumer;
          yield* consumer.deliverQueued;
          // A reaction never counts on the badge: Ada has nothing unread.
          assert.deepStrictEqual(consumer.requests[0]?.body.aps, {
            alert: { title: "Grace reacted 🚀 in # general", subtitle: "Team" },
            "thread-id": general,
            badge: 0,
          });
          assert.notInclude(JSON.stringify(consumer.requests), "shipped the release");
          assert.notInclude(logLines.join("\n"), adaToken);
        }),
      ),
    timeout,
  );

  it.live("never sends the text with Show the message off, nor logs a token or a text", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const general = yield* generalOf(team);
        yield* saveSettings(team, team.grace, { notifyAbout: "all", showMessage: false });
        const graceToken = yield* registerNew(team, team.grace);
        const consumer = yield* makeConsumer(team, {
          answer: () =>
            new Response(JSON.stringify({ reason: "TopicDisallowed" }), { status: 400 }),
        });
        yield* send(team, team.ada, general, "the secret launch plan");
        assert.notInclude(JSON.stringify(team.pushJobs), "the secret launch plan");
        yield* consumer.deliverQueued;
        assert.deepStrictEqual(consumer.requests[0]?.body.aps.alert, {
          title: "Ada in # general",
          subtitle: "Team",
          body: "New message",
        });
        assert.notInclude(JSON.stringify(consumer.requests), "the secret launch plan");
        const logged = consumer.logLines.join("\n");
        assert.include(logged, "APNs did not take a push.");
        assert.notInclude(logged, graceToken);
        assert.notInclude(logged, "the secret launch plan");
      }),
    ),
  );

  it.live(
    "someone online on the desktop still gets the push, and the consumer never asks the room",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const linusToken = yield* registerNew(team, team.linus);
          const consumer = yield* makeConsumer(team);
          team.recordedRooms.online.push(team.linus.user.id);
          yield* send(team, team.ada, general, `${personToken(team.linus.user.id)} ping`);
          team.recordedRooms.onlineAsks.splice(0);
          assert.deepStrictEqual(yield* consumer.deliverQueued, [{ retryInSeconds: null }]);
          assert.deepStrictEqual(
            consumer.requests.map((request) => request.token),
            [linusToken],
          );
          assert.deepStrictEqual(team.recordedRooms.onlineAsks, []);

          // Signing out the session removes its push device even without DELETE /api/push/devices.
          const signOut = yield* team.fetch(
            "/api/auth/sign-out",
            jsonRequest("POST", team.linus.token, {}),
          );
          assert.strictEqual(signOut.status, 200);
          assert.deepStrictEqual(yield* devicesOf(team, team.linus), []);
        }),
      ),
  );

  it.live(
    "removes dead tokens, and retries a busy gateway for the devices not reached alone",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const reached = yield* registerNew(team, team.linus);
          const unregistered = yield* registerNew(team, team.linus);
          const otherTopic = yield* registerNew(team, team.linus);
          const busy = yield* registerNew(team, team.linus);
          const answers = new Map<string, () => Response>([
            [
              unregistered,
              () => new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 }),
            ],
            [
              otherTopic,
              () =>
                new Response(JSON.stringify({ reason: "DeviceTokenNotForTopic" }), { status: 400 }),
            ],
            [
              busy,
              () =>
                new Response(JSON.stringify({ reason: "TooManyRequests" }), {
                  status: 429,
                  headers: { "retry-after": "120" },
                }),
            ],
          ]);
          const consumer = yield* makeConsumer(team, {
            answer: (token) => answers.get(token)?.() ?? new Response(null),
          });
          yield* send(team, team.ada, general, `${personToken(team.linus.user.id)} deploy`);
          assert.deepStrictEqual(yield* consumer.deliverQueued, [{ retryInSeconds: null }]);
          assert.deepStrictEqual(
            consumer.requests.map((request) => request.token).toSorted(),
            [reached, unregistered, otherTopic, busy].toSorted(),
          );
          const left = yield* devicesOf(team, team.linus);
          assert.deepStrictEqual(
            left.map((device) => device.token).toSorted(),
            [reached, busy].toSorted(),
          );
          const busyId = left.find((device) => device.token === busy)?.id;
          assert.strictEqual(team.pushJobs.length, 1);
          assert.strictEqual(team.pushJobs[0]?.targetDeviceId, busyId);
          assert.strictEqual(team.pushWork.retries.length, 1);
          assert.strictEqual(team.pushWork.retries[0]?.delaySeconds, 120);

          // The gateway is back: the retry reaches the busy device alone.
          answers.delete(busy);
          consumer.requests.splice(0);
          assert.deepStrictEqual(yield* consumer.deliverQueued, [{ retryInSeconds: null }]);
          assert.deepStrictEqual(
            consumer.requests.map((request) => request.token),
            [busy],
          );

          // One device, rate limited: the whole job comes back after Apple's delay.
          const graceToken = yield* registerNew(team, team.grace);
          answers.set(
            graceToken,
            () =>
              new Response(JSON.stringify({ reason: "TooManyRequests" }), {
                status: 429,
                headers: { "retry-after": "60" },
              }),
          );
          yield* send(team, team.ada, general, `${personToken(team.grace.user.id)} later`);
          assert.deepStrictEqual(yield* consumer.deliverQueued, [{ retryInSeconds: 60 }]);
          assert.deepStrictEqual(team.pushJobs, []);
          assert.strictEqual((yield* devicesOf(team, team.grace)).length, 1);
        }),
      ),
    timeout,
  );

  it.live("with APNs not set up, a job is done and nothing is sent", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const general = yield* generalOf(team);
        yield* registerNew(team, team.linus);
        const consumer = yield* makeConsumer(team, { apnsSetUp: false });
        yield* send(team, team.ada, general, `${personToken(team.linus.user.id)} hi`);
        assert.deepStrictEqual(yield* consumer.deliverQueued, [{ retryInSeconds: null }]);
        assert.deepStrictEqual(consumer.requests, []);
      }),
    ),
  );

  it.live(
    "sends each device to its own bundle's topic: the App Store build's and a development build's",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const storeToken = yield* registerNew(team, team.linus);
          const developmentToken = newApnsToken();
          yield* expectJson(
            yield* register(
              team,
              team.linus,
              iosDevice(developmentToken, "sandbox", mobileDevelopmentBundleId),
            ),
            200,
            PushDeviceRegistered,
          );
          const consumer = yield* makeConsumer(team);
          yield* send(team, team.ada, general, `${personToken(team.linus.user.id)} both`);
          assert.deepStrictEqual(yield* consumer.deliverQueued, [{ retryInSeconds: null }]);
          const sent = consumer.requests
            .map(({ url, token, topic }) => ({ sandbox: url.includes("sandbox"), token, topic }))
            .toSorted((a, b) => Number(a.sandbox) - Number(b.sandbox));
          assert.deepStrictEqual(sent, [
            { sandbox: false, token: storeToken, topic: mobileBundleId },
            { sandbox: true, token: developmentToken, topic: mobileDevelopmentBundleId },
          ]);
        }),
      ),
  );

  it.live(
    "with APNS_BUNDLE_ID naming the development build, skips the App Store build's devices",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          yield* registerNew(team, team.linus);
          const developmentToken = newApnsToken();
          yield* expectJson(
            yield* register(
              team,
              team.linus,
              iosDevice(developmentToken, "sandbox", mobileDevelopmentBundleId),
            ),
            200,
            PushDeviceRegistered,
          );
          const consumer = yield* makeConsumer(team, { bundleId: mobileDevelopmentBundleId });
          yield* send(team, team.ada, general, `${personToken(team.linus.user.id)} dev only`);
          assert.deepStrictEqual(yield* consumer.deliverQueued, [{ retryInSeconds: null }]);
          assert.deepStrictEqual(
            consumer.requests.map(({ token, topic }) => ({ token, topic })),
            [{ token: developmentToken, topic: mobileDevelopmentBundleId }],
          );
        }),
      ),
  );

  it.live(
    "skips devices registered for another bundle so a misconfigured topic deletes nothing",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const token = yield* registerNew(team, team.linus);
          const consumer = yield* makeConsumer(team, {
            bundleId: "com.example.other",
            answer: () =>
              new Response(JSON.stringify({ reason: "DeviceTokenNotForTopic" }), { status: 400 }),
          });
          yield* send(team, team.ada, general, `${personToken(team.linus.user.id)} hi`);
          assert.deepStrictEqual(yield* consumer.deliverQueued, [{ retryInSeconds: null }]);
          assert.deepStrictEqual(consumer.requests, []);
          assert.deepStrictEqual(
            (yield* devicesOf(team, team.linus)).map((device) => device.token),
            [token],
          );
        }),
      ),
  );

  it.live("retries the original job when handing off per-device retries fails", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const general = yield* generalOf(team);
        yield* registerNew(team, team.linus);
        const busy = yield* registerNew(team, team.linus);
        const consumer = yield* makeConsumer(team, {
          failRetryHandoff: true,
          answer: (token) =>
            token === busy
              ? new Response(JSON.stringify({ reason: "TooManyRequests" }), {
                  status: 429,
                  headers: { "retry-after": "90" },
                })
              : new Response(null),
        });
        yield* send(team, team.ada, general, `${personToken(team.linus.user.id)} retry-handoff`);
        assert.deepStrictEqual(yield* consumer.deliverQueued, [{ retryInSeconds: 90 }]);
        assert.deepStrictEqual(team.pushJobs, []);
      }),
    ),
  );

  it.live("does not queue another push when retrying the channel's latest message", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const general = yield* generalOf(team);
        const clientMessageId = crypto.randomUUID();
        const firstId = yield* send(team, team.ada, general, "hello once", { clientMessageId });
        assert.strictEqual(team.pushJobs.length, 1);
        team.pushJobs.splice(0);
        // Same clientMessageId with no intervening message: returns the saved
        // row (still the latest sequence) and must not push again.
        const retriedId = yield* send(team, team.ada, general, "hello once", { clientMessageId });
        assert.strictEqual(retriedId, firstId);
        assert.deepStrictEqual(team.pushJobs, []);
      }),
    ),
  );

  it.effect("chunks per-device retries to Cloudflare's 100-message sendBatch limit", () =>
    Effect.gen(function* () {
      const retries = Array.from({ length: pushQueueMaxBatchMessages * 2 + 5 }, (_, index) => ({
        job: {
          kind: "message" as const,
          workspaceId: "w1",
          channelId: "c1",
          messageId: "m1",
          targetDeviceId: `device-${index}`,
        },
        delaySeconds: index === 0 ? 120 : 30,
      }));
      const batches: Array<
        ReadonlyArray<{ readonly body: PushJob; readonly delaySeconds: number }>
      > = [];
      const ok = yield* sendPushRetries(retries, (chunk) => {
        batches.push(chunk);
        return Promise.resolve();
      });
      assert.isTrue(ok);
      assert.deepStrictEqual(
        batches.map((batch) => batch.length),
        [pushQueueMaxBatchMessages, pushQueueMaxBatchMessages, 5],
      );
      assert.strictEqual(batches[0]?.[0]?.delaySeconds, 121);
      assert.strictEqual(batches[2]?.[4]?.body.targetDeviceId, "device-204");

      let calls = 0;
      const failed = yield* sendPushRetries(retries, () => {
        calls += 1;
        return calls === 2 ? Promise.reject(new Error("queue down")) : Promise.resolve();
      });
      assert.isFalse(failed);
      assert.strictEqual(calls, 2);
    }),
  );
});

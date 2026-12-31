import { assert } from "@effect/vitest";
import { pushDevicesForTests } from "@zeke/db/testing";
import {
  ChannelList,
  channelMessagesPath,
  MessageSent,
  messageReactionPath,
  mobileBundleId,
  notificationSettingsPath,
  PushDeviceRegistered,
  pushDevicesPath,
  workspaceChannelsPath,
} from "@zeke/shared";
import { Effect, Logger, Schema } from "effect";
import { makeApnsClient } from "../src/push/apnsClient.ts";
import { fcmTokenEndpoint, makeFcmClient } from "../src/push/fcmClient.ts";
import type { PushJob } from "../src/push/pushJobs.ts";
import { makePushDelivery } from "../src/push/pushService.ts";
import { makeTestApnsSetUp, newApnsToken, requestJsonOf, requestUrlOf } from "./apnsTestKeys.ts";
import { makeTestFcmSetUp, newFcmToken } from "./fcmTestKeys.ts";
import type { TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  expectJson,
  jsonHeaders,
  jsonRequest,
  onDatabase,
  type Team,
} from "./testRoutes.ts";

/**
 * What the push tests share (`push.test.ts`, `pushBadge.test.ts`): the
 * device and message routes as a person uses them, and the push queue's
 * consumer over a fake APNs and optional fake FCM.
 */

export const iosDevice = (
  token: string,
  environment: "production" | "sandbox" = "production",
  bundleId: string = mobileBundleId,
) => ({
  platform: "ios",
  token,
  environment,
  bundleId,
});

export const androidDevice = (
  token: string,
  environment: "production" | "sandbox" = "production",
  bundleId: string = mobileBundleId,
) => ({
  platform: "android",
  token,
  environment,
  bundleId,
});

export const register = (team: Team, session: TestSession, body: unknown) =>
  team.fetch(pushDevicesPath, jsonRequest("POST", session.token, body));

export const unregister = (team: Team, session: TestSession, body: unknown) =>
  team.fetch(pushDevicesPath, jsonRequest("DELETE", session.token, body));

/** Registers a new iOS device for `session` through the route; answers its token. */
export const registerNew = (team: Team, session: TestSession) =>
  Effect.gen(function* () {
    const token = newApnsToken();
    yield* expectJson(yield* register(team, session, iosDevice(token)), 200, PushDeviceRegistered);
    return token;
  });

/** Registers a new Android device for `session` through the route; answers its token. */
export const registerNewAndroid = (team: Team, session: TestSession) =>
  Effect.gen(function* () {
    const token = newFcmToken();
    yield* expectJson(
      yield* register(team, session, androidDevice(token)),
      200,
      PushDeviceRegistered,
    );
    return token;
  });

export const devicesOf = (team: Team, session: TestSession) =>
  onDatabase(team.database, pushDevicesForTests(session.user.id));

export const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.ada.token),
    });
    const list = yield* expectJson(response, 200, ChannelList);
    return list.channels.find((channel) => channel.isGeneral)?.id ?? "";
  });

export const send = (
  team: Team,
  session: TestSession,
  channelId: string,
  text: string,
  options: {
    readonly parentMessageId?: string;
    readonly clientMessageId?: string;
    readonly sentByAgent?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(
      channelMessagesPath(team.workspaceId, channelId),
      jsonRequest("POST", session.token, {
        clientMessageId: options.clientMessageId ?? crypto.randomUUID(),
        text,
        ...(options.sentByAgent === undefined ? {} : { sentByAgent: options.sentByAgent }),
        ...(options.parentMessageId === undefined
          ? {}
          : { parentMessageId: options.parentMessageId }),
      }),
    );
    return (yield* expectJson(response, 200, MessageSent)).message.id;
  });

export const react = (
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

export const saveSettings = (team: Team, session: TestSession, values: Record<string, unknown>) =>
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

/** The JSON body of an alert, as this server writes it. */
export const ApnsBody = Schema.Struct({
  aps: Schema.Struct({
    alert: Schema.Struct({
      title: Schema.String,
      subtitle: Schema.String,
      body: Schema.optionalKey(Schema.String),
    }),
    "thread-id": Schema.String,
    badge: Schema.optionalKey(Schema.Number),
    sound: Schema.optionalKey(Schema.String),
  }),
  workspaceId: Schema.String,
  channelId: Schema.String,
  messageId: Schema.String,
  parentMessageId: Schema.optionalKey(Schema.String),
});

const decodeApnsBody = Schema.decodeUnknownSync(ApnsBody);

/** The JSON body of a doc's alert: `kind: "doc"`, its doc and maybe a comment, and no channel. */
export const DocApnsBody = Schema.Struct({
  aps: ApnsBody.fields.aps,
  kind: Schema.Literal("doc"),
  workspaceId: Schema.String,
  docId: Schema.String,
  commentId: Schema.optionalKey(Schema.String),
});

const decodeDocApnsBody = Schema.decodeUnknownSync(DocApnsBody);

/** The JSON body of a badge-only push: the badge and nothing else. */
const decodeBadgeBody = Schema.decodeUnknownSync(
  Schema.Struct({ aps: Schema.Struct({ badge: Schema.Number }) }).check(
    Schema.makeFilter(
      (body) =>
        JSON.stringify(body) === JSON.stringify({ aps: { badge: body.aps.badge } }) ||
        "the badge alone",
    ),
  ),
);

interface ApnsHeaders {
  readonly url: string;
  readonly token: string;
  readonly topic: string | null;
  readonly pushType: string | null;
  readonly priority: string | null;
  readonly collapseId: string | null;
}

export interface ApnsRequest extends ApnsHeaders {
  readonly body: typeof ApnsBody.Type;
}

export interface DocApnsRequest extends ApnsHeaders {
  readonly body: typeof DocApnsBody.Type;
}

export interface ApnsBadgeRequest extends ApnsHeaders {
  readonly badge: number;
}

export const FcmBody = Schema.Struct({
  message: Schema.Struct({
    token: Schema.String,
    notification: Schema.Struct({
      title: Schema.String,
      body: Schema.optionalKey(Schema.String),
    }),
    data: Schema.Record(Schema.String, Schema.String),
    android: Schema.Struct({
      priority: Schema.String,
      collapse_key: Schema.String,
      notification: Schema.Struct({
        tag: Schema.String,
        channel_id: Schema.String,
        default_sound: Schema.Boolean,
        notification_count: Schema.optionalKey(Schema.Number),
      }),
    }),
  }),
});

const decodeFcmBody = Schema.decodeUnknownSync(FcmBody);

export interface FcmRequest {
  readonly url: string;
  readonly token: string;
  readonly body: typeof FcmBody.Type;
}

/**
 * The push queue's consumer over the team's database and rooms, with a
 * fake APNs and optional fake FCM that answer each token by `answer` /
 * `fcmAnswer` (200 by default) and keep the alerts and badges they got, and
 * `deliverQueued` to hand it every job queued so far, delayed ones included.
 */
export const makeConsumer = (
  team: Team,
  options: {
    readonly answer?: (token: string) => Response;
    readonly fcmAnswer?: (token: string) => Response;
    readonly apnsSetUp?: boolean;
    readonly fcmSetUp?: boolean;
    readonly bundleId?: string;
    readonly fcmBundleId?: string;
    readonly failRetryHandoff?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const { setUp } = yield* makeTestApnsSetUp(
      options.bundleId === undefined ? {} : { bundleId: options.bundleId },
    );
    const fcm =
      options.fcmSetUp === true
        ? yield* makeTestFcmSetUp(
            options.fcmBundleId === undefined ? {} : { bundleId: options.fcmBundleId },
          )
        : undefined;
    const requests: Array<ApnsRequest> = [];
    const docRequests: Array<DocApnsRequest> = [];
    const badgeRequests: Array<ApnsBadgeRequest> = [];
    const fcmRequests: Array<FcmRequest> = [];
    const logLines: Array<string> = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrlOf(input);
      const token = url.split("/").at(-1) ?? "";
      const headers = new Headers(init?.headers);
      const sent: ApnsHeaders = {
        url,
        token,
        topic: headers.get("apns-topic"),
        pushType: headers.get("apns-push-type"),
        priority: headers.get("apns-priority"),
        collapseId: headers.get("apns-collapse-id"),
      };
      const json = requestJsonOf(init);
      if (typeof json === "object" && json !== null && "kind" in json && json.kind === "doc") {
        docRequests.push({ ...sent, body: decodeDocApnsBody(json) });
      } else if (JSON.stringify(json).includes('"alert"')) {
        requests.push({ ...sent, body: decodeApnsBody(json) });
      } else {
        badgeRequests.push({ ...sent, badge: decodeBadgeBody(json).aps.badge });
      }
      return options.answer?.(token) ?? new Response(null);
    };
    const fcmFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrlOf(input);
      if (url === fcmTokenEndpoint) {
        return new Response(JSON.stringify({ access_token: "ya29.test-fcm", expires_in: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const body = decodeFcmBody(requestJsonOf(init));
      fcmRequests.push({ url, token: body.message.token, body });
      return (
        options.fcmAnswer?.(body.message.token) ??
        new Response(JSON.stringify({ name: "projects/test/messages/1" }))
      );
    };
    const delivery = makePushDelivery({
      run: (query) => onDatabase(team.database, query),
      apns:
        options.apnsSetUp === false
          ? undefined
          : makeApnsClient(setUp, { fetch, tokens: new Map() }),
      fcm:
        fcm === undefined
          ? undefined
          : makeFcmClient(fcm.setUp, { fetch: fcmFetch, tokens: new Map() }),
      enqueueDelayed:
        options.failRetryHandoff === true
          ? () => Effect.succeed(false)
          : team.pushWork.work.enqueueDelayed,
    });
    const collect = Logger.make((logOptions) => {
      logLines.push(JSON.stringify(Logger.formatStructured.log(logOptions)));
    });
    const deliverQueued = Effect.suspend(() =>
      Effect.forEach(team.pushJobs.splice(0), (job: PushJob) => delivery.deliver(job)),
    ).pipe(Effect.provide(Logger.layer([collect])));
    return {
      requests,
      docRequests,
      badgeRequests,
      fcmRequests,
      logLines,
      deliverQueued,
      deliver: delivery.deliver,
    };
  });

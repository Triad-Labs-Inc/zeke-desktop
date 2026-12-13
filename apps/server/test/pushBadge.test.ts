import { assert, describe, it } from "@effect/vitest";
import {
  AppBadge,
  appBadgePath,
  channelNotifyPath,
  channelReadPath,
  channelUnreadPath,
} from "@zeke/shared";
import { personToken } from "@zeke/shared/mentionTokens";
import { Effect } from "effect";
import { badgeRepeatKey } from "../src/push/pushQueue.ts";
import type { TestSession } from "./testBetterAuth.ts";
import {
  devicesOf,
  generalOf,
  makeConsumer,
  registerNew,
  registerNewAndroid,
  saveSettings,
  send,
} from "./pushTestKit.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonRequest,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * Badge-only pushes against the real local Postgres: a read elsewhere (or
 * a mute) queues an id-only job for a person with a phone, and the
 * consumer sends `{"aps":{"badge":n}}` only where the phone was sent
 * another count. The team is `testRoutes.ts`'s.
 */

/** Marks `channelId` read through the route, as far as it goes. */
const markRead = (team: Team, session: TestSession, channelId: string) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(
      channelReadPath(team.workspaceId, channelId),
      jsonRequest("POST", session.token, { sequence: 1_000_000 }),
    );
    assert.strictEqual(response.status, 200);
    yield* bodyText(response);
  });

describe("badge-only pushes after a read elsewhere", () => {
  it.live("send the phone its new badge with no alert, at the priority of an alert", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const general = yield* generalOf(team);
        const linusToken = yield* registerNew(team, team.linus);
        const consumer = yield* makeConsumer(team);
        yield* send(team, team.ada, general, `${personToken(team.linus.user.id)} look`);
        yield* consumer.deliverQueued;
        assert.strictEqual(consumer.requests[0]?.body.aps.badge, 1);

        // Linus reads on his computer: one delayed job of his id alone.
        yield* markRead(team, team.linus, general);
        assert.deepStrictEqual(team.pushWork.retries, [
          { job: { kind: "badge", userId: team.linus.user.id }, delaySeconds: 3 },
        ]);
        yield* consumer.deliverQueued;
        assert.deepStrictEqual(consumer.badgeRequests, [
          {
            url: `https://api.push.apple.com/3/device/${linusToken}`,
            token: linusToken,
            topic: consumer.requests[0]?.topic ?? null,
            pushType: "alert",
            priority: "10",
            collapseId: null,
            badge: 0,
          },
        ]);
        assert.notInclude(consumer.logLines.join("\n"), linusToken);
      }),
    ),
  );

  it.live("send nothing for a read that moved nothing, or a count the phone was sent", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const general = yield* generalOf(team);
        yield* registerNew(team, team.linus);
        const consumer = yield* makeConsumer(team);
        yield* markRead(team, team.linus, general);
        assert.deepStrictEqual(team.pushJobs, []);

        // The alert of a mention notes its badge: the same count is not sent again.
        yield* send(team, team.ada, general, `${personToken(team.linus.user.id)} look`);
        yield* consumer.deliverQueued;
        yield* consumer.deliver({ kind: "badge", userId: team.linus.user.id });
        assert.deepStrictEqual(consumer.badgeRequests, []);

        // Grace has no phone: her read queues nothing at all.
        yield* markRead(team, team.grace, general);
        assert.deepStrictEqual(team.pushJobs, []);
      }),
    ),
  );

  it.live("follow a mark unread and a mute, which change the count too", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const general = yield* generalOf(team);
        yield* registerNew(team, team.linus);
        const consumer = yield* makeConsumer(team);
        const mention = yield* send(
          team,
          team.ada,
          general,
          `${personToken(team.linus.user.id)} look`,
        );
        yield* markRead(team, team.linus, general);
        yield* consumer.deliverQueued;
        consumer.badgeRequests.splice(0);

        const unread = yield* team.fetch(
          channelUnreadPath(team.workspaceId, general),
          jsonRequest("POST", team.linus.token, {
            messageId: mention,
            markId: crypto.randomUUID(),
          }),
        );
        assert.strictEqual(unread.status, 200);
        yield* bodyText(unread);
        yield* consumer.deliverQueued;
        assert.deepStrictEqual(
          consumer.badgeRequests.map((request) => request.badge),
          [1],
        );

        // A mute queues a job; a channel counts its mentions either way, so nothing is sent.
        const muted = yield* team.fetch(
          channelNotifyPath(team.workspaceId, general),
          jsonRequest("PUT", team.linus.token, { setting: "nothing" }),
        );
        assert.strictEqual(muted.status, 200);
        yield* bodyText(muted);
        assert.deepStrictEqual(
          team.pushJobs.map((job) => job.kind),
          ["badge"],
        );
        yield* consumer.deliverQueued;
        assert.strictEqual(consumer.badgeRequests.length, 1);
      }),
    ),
  );

  it.live(
    "compare with the count the open app showed, not only the last push's",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          yield* registerNew(team, team.linus);
          const consumer = yield* makeConsumer(team);
          yield* send(team, team.ada, general, `${personToken(team.linus.user.id)} look`);
          yield* consumer.deliverQueued;
          yield* markRead(team, team.linus, general);
          yield* consumer.deliverQueued;
          assert.deepStrictEqual(
            consumer.badgeRequests.map((request) => request.badge),
            [0],
          );
          consumer.badgeRequests.splice(0);

          // A mention that pushes nothing; the open app reads the badge and shows 1.
          yield* saveSettings(team, team.linus, { notifyAbout: "nothing" });
          yield* send(team, team.ada, general, `${personToken(team.linus.user.id)} again`);
          yield* consumer.deliverQueued;
          assert.strictEqual(consumer.requests.length, 1);
          const shown = yield* team.fetch(appBadgePath, { headers: bearer(team.linus.token) });
          assert.deepStrictEqual(yield* expectJson(shown, 200, AppBadge), {
            _tag: "AppBadge",
            count: 1,
          });

          // Read on the computer: the phone showing 1 is sent 0.
          yield* markRead(team, team.linus, general);
          yield* consumer.deliverQueued;
          assert.deepStrictEqual(
            consumer.badgeRequests.map((request) => request.badge),
            [0],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "forget a dead token, and try a busy gateway again",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          yield* registerNew(team, team.linus);
          yield* send(team, team.ada, general, `${personToken(team.linus.user.id)} look`);
          team.pushJobs.splice(0);
          const busy = yield* makeConsumer(team, {
            answer: () => new Response(null, { status: 503 }),
          });
          assert.deepStrictEqual(
            yield* busy.deliver({ kind: "badge", userId: team.linus.user.id }),
            {
              retryInSeconds: 30,
            },
          );
          const gone = yield* makeConsumer(team, {
            answer: () => new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 }),
          });
          yield* gone.deliver({ kind: "badge", userId: team.linus.user.id });
          assert.deepStrictEqual(yield* devicesOf(team, team.linus), []);
        }),
      ),
    timeout,
  );

  it("go once per person in a batch, a device's retry aside", () => {
    assert.strictEqual(badgeRepeatKey({ kind: "badge", userId: "ada" }), "ada");
    assert.strictEqual(badgeRepeatKey({ kind: "badge", userId: "bram" }), "bram");
    assert.isUndefined(
      badgeRepeatKey({ kind: "badge", userId: "ada", targetDeviceId: "device-1" }),
    );
    assert.isUndefined(
      badgeRepeatKey({ kind: "message", workspaceId: "w", channelId: "c", messageId: "m" }),
    );
  });

  it.live("skip Android devices for badge-only pushes", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const general = yield* generalOf(team);
        const iosToken = yield* registerNew(team, team.linus);
        const androidToken = yield* registerNewAndroid(team, team.linus);
        const consumer = yield* makeConsumer(team, { fcmSetUp: true });
        yield* send(team, team.ada, general, `${personToken(team.linus.user.id)} look`);
        yield* consumer.deliverQueued;
        assert.deepStrictEqual(
          consumer.fcmRequests.map((request) => request.token),
          [androidToken],
        );
        consumer.fcmRequests.splice(0);

        // Read on desktop: badge-only push goes to iOS only, never FCM.
        yield* markRead(team, team.linus, general);
        yield* consumer.deliverQueued;
        assert.deepStrictEqual(
          consumer.badgeRequests.map((request) => request.token),
          [iosToken],
        );
        assert.deepStrictEqual(consumer.fcmRequests, []);

        // With APNs off and FCM on, badge-only jobs are a no-op.
        const fcmOnly = yield* makeConsumer(team, { apnsSetUp: false, fcmSetUp: true });
        assert.deepStrictEqual(
          yield* fcmOnly.deliver({ kind: "badge", userId: team.linus.user.id }),
          { retryInSeconds: null },
        );
        assert.deepStrictEqual(fcmOnly.fcmRequests, []);
      }),
    ),
  );
});

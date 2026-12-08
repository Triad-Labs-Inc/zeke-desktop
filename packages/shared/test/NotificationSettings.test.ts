import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import {
  channelNotifyPath,
  ChannelNotifySaved,
  NotificationSettings,
  notificationSettingsPath,
  SaveNotificationSettingsRequest,
  SetChannelNotifyRequest,
} from "../src/index.ts";
import {
  defaultNotificationSettings,
  isNotificationsPaused,
  pausedUntilOf,
  pausePresetValues,
  pauseTomorrowHour,
} from "../src/notifySettings.ts";
import { isUtcInstantText } from "../src/utcInstants.ts";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const channelId = "22222222-2222-4222-8222-222222222222";

const fails = <A, E>(effect: Effect.Effect<A, E>) => Effect.flip(effect).pipe(Effect.asVoid);

describe("notification settings", () => {
  it.effect("the account's settings take the three choices and two flags", () =>
    Effect.gen(function* () {
      assert.strictEqual(notificationSettingsPath, "/api/me/notification-settings");
      const decode = Schema.decodeUnknownEffect(SaveNotificationSettingsRequest);
      assert.deepStrictEqual(
        yield* decode({ ...defaultNotificationSettings, extra: 1 }),
        defaultNotificationSettings,
      );
      for (const wrong of [
        {},
        { ...defaultNotificationSettings, notifyAbout: "everything" },
        { ...defaultNotificationSettings, playSound: "yes" },
        { notifyAbout: "all", showMessage: true },
      ]) {
        yield* fails(decode(wrong));
      }
      const answer = { _tag: "NotificationSettings", ...defaultNotificationSettings } as const;
      const decoded = yield* Schema.decodeEffect(NotificationSettings)(answer);
      assert.deepStrictEqual(yield* Schema.encodeEffect(NotificationSettings)(decoded), answer);
    }),
  );

  it.effect("reactions to my messages may be missing, from an older app or server", () =>
    Effect.gen(function* () {
      const { notifyReactions: _left, ...older } = defaultNotificationSettings;
      // An older app saves the three others alone: nothing says to change it.
      assert.deepStrictEqual(
        yield* Schema.decodeUnknownEffect(SaveNotificationSettingsRequest)(older),
        older,
      );
      assert.deepStrictEqual(
        yield* Schema.decodeUnknownEffect(SaveNotificationSettingsRequest)({
          ...older,
          notifyReactions: false,
        }),
        { ...older, notifyReactions: false },
      );
      yield* fails(
        Schema.decodeUnknownEffect(SaveNotificationSettingsRequest)({
          ...older,
          notifyReactions: "no",
        }),
      );
      // An older server answers none.
      const answer = yield* Schema.decodeUnknownEffect(NotificationSettings)({
        _tag: "NotificationSettings",
        ...older,
      });
      assert.isUndefined(answer.notifyReactions);
    }),
  );

  it.effect("a pause may be missing, null, or an ISO 8601 time in UTC, and nothing else", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(SaveNotificationSettingsRequest);
      const { pausedUntil: _left, ...older } = defaultNotificationSettings;
      // An older app saves without it: nothing says to change it.
      assert.deepStrictEqual(yield* decode(older), older);
      assert.deepStrictEqual(yield* decode({ ...older, pausedUntil: null }), {
        ...older,
        pausedUntil: null,
      });
      for (const pausedUntil of ["2026-12-08T09:00:00Z", "2026-12-08T09:00:00.123456Z"]) {
        assert.deepStrictEqual(yield* decode({ ...older, pausedUntil }), { ...older, pausedUntil });
      }
      for (const pausedUntil of [
        "tomorrow",
        "2026-12-08",
        "2026-12-08T09:00:00+01:00",
        "2026-02-30T09:00:00Z",
        "2026-12-08T24:00:00Z",
        12,
      ]) {
        yield* fails(decode({ ...older, pausedUntil }));
      }
      // An older server answers none; the window's view always carries it.
      const answer = yield* Schema.decodeUnknownEffect(NotificationSettings)({
        _tag: "NotificationSettings",
        ...older,
      });
      assert.isUndefined(answer.pausedUntil);
    }),
  );

  it("a pause holds until its end, and its presets end where they say", () => {
    const now = Date.parse("2026-12-07T15:20:00.000Z");
    assert.isFalse(isNotificationsPaused(null, now));
    assert.isTrue(isNotificationsPaused("2026-12-07T15:21:00.000Z", now));
    // The end itself, and any time after it, is no longer paused.
    assert.isFalse(isNotificationsPaused("2026-12-07T15:20:00.000Z", now));
    assert.isFalse(isNotificationsPaused("2026-12-07T15:00:00.000Z", now));
    assert.isFalse(isNotificationsPaused("not a time", now));
    assert.isTrue(isUtcInstantText(new Date(now).toISOString()));

    assert.deepStrictEqual(pausePresetValues, ["30-minutes", "1-hour", "tomorrow"]);
    assert.strictEqual(pausedUntilOf("30-minutes", now), "2026-12-07T15:50:00.000Z");
    assert.strictEqual(pausedUntilOf("1-hour", now), "2026-12-07T16:20:00.000Z");
    // Tomorrow at 9:00 in the computer's own time zone.
    const tomorrow = new Date(pausedUntilOf("tomorrow", now));
    const expected = new Date(now);
    expected.setDate(expected.getDate() + 1);
    expected.setHours(pauseTomorrowHour, 0, 0, 0);
    assert.strictEqual(tomorrow.getTime(), expected.getTime());
    assert.strictEqual(tomorrow.getHours(), pauseTomorrowHour);
    for (const preset of pausePresetValues) {
      assert.isTrue(isUtcInstantText(pausedUntilOf(preset, now)));
      assert.isTrue(isNotificationsPaused(pausedUntilOf(preset, now), now));
    }
  });

  it.effect("a channel's setting takes one of its four choices", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        channelNotifyPath(workspaceId, channelId),
        `/api/workspaces/${workspaceId}/channels/${channelId}/notification-setting`,
      );
      const decode = Schema.decodeUnknownEffect(SetChannelNotifyRequest);
      for (const setting of ["usual", "all", "mentions", "nothing"] as const) {
        assert.deepStrictEqual(yield* decode({ setting }), { setting });
      }
      for (const wrong of [{}, { setting: "loud" }, { setting: 1 }]) {
        yield* fails(decode(wrong));
      }
      const answer = { _tag: "ChannelNotifySaved", channelId, setting: "mentions" } as const;
      assert.deepStrictEqual(yield* Schema.decodeUnknownEffect(ChannelNotifySaved)(answer), answer);
    }),
  );
});

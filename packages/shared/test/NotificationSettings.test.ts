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
import { defaultNotificationSettings } from "../src/notifySettings.ts";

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

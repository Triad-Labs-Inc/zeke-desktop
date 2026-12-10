import { Schema } from "effect";
import { mobileBundleIds } from "./desktopSignIn.ts";

/**
 * The mobile app's push devices: where the server sends a phone the
 * notifications a computer would show (`notificationRules.ts` decides for
 * both). A device belongs to the signed-in account, never to a workspace,
 * like the account's notification settings: the server takes the person
 * from the session, never from the body.
 *
 * `POST` registers the phone's token for the signed-in person
 * ({@link RegisterPushDeviceRequest}, `content-type: application/json`),
 * answered {@link PushDeviceRegistered}; a token another account held
 * moves to this one, so a phone signed into a new account stops getting
 * the old one's pushes. `DELETE` removes it ({@link UnregisterPushDeviceRequest}),
 * answered {@link PushDeviceUnregistered} whether or not it was the
 * person's. Only iOS (APNs) is taken for now.
 */
export const pushDevicesPath = "/api/push/devices";

/** The platforms a push device may be on; the database's CHECK reads the same list. */
export const pushPlatforms = ["ios", "android"] as const;

export type PushPlatform = (typeof pushPlatforms)[number];

/** APNs' two gateways: a TestFlight or App Store build is `production`, a development build `sandbox`. */
export const pushEnvironments = ["production", "sandbox"] as const;

export type PushEnvironment = (typeof pushEnvironments)[number];

/** The longest token the database keeps, for any platform. */
export const pushTokenMaxLength = 512;

/** The longest bundle ID the database keeps. */
export const pushBundleIdMaxLength = 255;

/**
 * An APNs device token as the iOS app sends it: hexadecimal, 32 bytes
 * today, with room for Apple to make it longer. The server stores it in
 * lowercase ({@link normalizedPushToken}), so one phone is one row.
 */
const apnsDeviceTokenPattern = /^[0-9a-fA-F]{64,200}$/;

/** A token as the server stores and compares it: an APNs token in lowercase. */
export const normalizedPushToken = (token: string) => token.toLowerCase();

const ApnsDeviceToken = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      apnsDeviceTokenPattern.test(value) ||
      "an APNs device token: 64 to 200 hexadecimal characters",
  ),
);

export const PushEnvironment = Schema.Literals(pushEnvironments);

/**
 * The body of `POST` {@link pushDevicesPath}: one of the app's own bundle
 * IDs only (the App Store build's or a development build's), so a token
 * from another app is never stored. The server sends each device's pushes
 * to its own bundle ID's topic.
 */
export const RegisterPushDeviceRequest = Schema.Struct({
  platform: Schema.Literal("ios"),
  token: ApnsDeviceToken,
  environment: PushEnvironment,
  bundleId: Schema.Literals(mobileBundleIds),
});

export type RegisterPushDeviceRequest = typeof RegisterPushDeviceRequest.Type;

/** The body of `DELETE` {@link pushDevicesPath}. */
export const UnregisterPushDeviceRequest = Schema.Struct({
  platform: Schema.Literal("ios"),
  token: ApnsDeviceToken,
  environment: PushEnvironment,
});

export type UnregisterPushDeviceRequest = typeof UnregisterPushDeviceRequest.Type;

export const PushDeviceRegistered = Schema.TaggedStruct("PushDeviceRegistered", {});

export type PushDeviceRegistered = typeof PushDeviceRegistered.Type;

export const PushDeviceUnregistered = Schema.TaggedStruct("PushDeviceUnregistered", {});

export type PushDeviceUnregistered = typeof PushDeviceUnregistered.Type;

/**
 * The signed-in person's app badge, for the phone's icon while the app is
 * open: `GET` answers {@link AppBadge}. Like the devices, it is the
 * session's person's, never a workspace's. The same number every push carries
 * as `aps.badge` and the desktop Dock shows: unread direct messages and
 * unread mentions in channels over all of the person's workspaces
 * (`badgeCountOfChannel` in `unreadCounts.ts`).
 */
export const appBadgePath = "/api/push/badge";

export const AppBadge = Schema.TaggedStruct("AppBadge", {
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type AppBadge = typeof AppBadge.Type;

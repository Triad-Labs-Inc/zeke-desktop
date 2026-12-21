import { Schema } from "effect";

/**
 * What the window needs for Settings › General's diagnostics switch and to
 * start its own product analytics. `telemetry.json` at the root of the
 * user-data folder remembers the computer's switch, and what this computer
 * knows of each account's own choice (`analyticsConsent.ts`). A build without a PostHog project token has no telemetry at
 * all (`available: false`), and Settings shows no switch.
 */
export const TelemetryView = Schema.TaggedStruct("TelemetryView", {
  /** Whether this build has telemetry at all; `false` means nothing is ever sent. */
  available: Schema.Boolean,
  /** Whether the person lets Zeke send pseudonymous usage and crash diagnostics. */
  enabled: Schema.Boolean,
  /** Whether they also asked for masked session replay; never `true` while `enabled` is `false`. */
  sessionReplayEnabled: Schema.Boolean,
  /**
   * The account `enabled` speaks for, or `null` for nobody signed in. While
   * another one is on screen its choice is not known yet, and the window
   * says nothing about it.
   */
  accountId: Schema.NullOr(Schema.String),
  /** Where the window sends (`<server>/ingest`), or `null` when nothing is sent. */
  ingestUrl: Schema.NullOr(Schema.String),
  /** The app's version, for every event's properties. */
  appVersion: Schema.String,
  /** The last problem the person should hear about, as a plain sentence, or `null`. */
  notice: Schema.NullOr(Schema.String),
});

export type TelemetryView = typeof TelemetryView.Type;
export type TelemetryViewEncoded = typeof TelemetryView.Encoded;

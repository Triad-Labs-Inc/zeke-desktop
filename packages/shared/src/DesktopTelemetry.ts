import { Schema } from "effect";

/**
 * What the window needs for Settings › General's diagnostics switch and to
 * start its own product analytics. It belongs to the computer, not to an
 * account: `telemetry.json` at the root of the user-data folder remembers
 * the choice. A build without a PostHog project token has no telemetry at
 * all (`available: false`), and Settings shows no switch.
 */
export const TelemetryView = Schema.TaggedStruct("TelemetryView", {
  /** Whether this build has telemetry at all; `false` means nothing is ever sent. */
  available: Schema.Boolean,
  /** Whether the person lets Zeke send anonymous usage and crash diagnostics. */
  enabled: Schema.Boolean,
  /** Where the window sends (`<server>/ingest`), or `null` when nothing is sent. */
  ingestUrl: Schema.NullOr(Schema.String),
  /** The app's version, for every event's properties. */
  appVersion: Schema.String,
  /** The last problem the person should hear about, as a plain sentence, or `null`. */
  notice: Schema.NullOr(Schema.String),
});

export type TelemetryView = typeof TelemetryView.Type;
export type TelemetryViewEncoded = typeof TelemetryView.Encoded;

import { Schema } from "effect";

/**
 * Whether a service can use its database.
 *
 * - `ok`: a write and a read-back of it succeeded.
 * - `unreachable`: the service has a database, but the query failed.
 * - `none`: the service has no database. The desktop app never has one, and
 *   a deployed server stage has none before launch.
 */
export const DatabaseStatus = Schema.Literals(["ok", "unreachable", "none"]);

export type DatabaseStatus = typeof DatabaseStatus.Type;

/**
 * A test event that proves the desktop app and the server share one Schema.
 * The server returns it from `/health`; the desktop main process sends one to
 * the window.
 */
export const HealthReport = Schema.TaggedStruct("HealthReport", {
  service: Schema.Literals(["server", "desktop"]),
  status: Schema.Literal("ok"),
  database: DatabaseStatus,
  checkedAt: Schema.DateTimeUtcFromString,
});

export type HealthReport = typeof HealthReport.Type;
export type HealthReportEncoded = typeof HealthReport.Encoded;

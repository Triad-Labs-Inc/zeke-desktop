import { Schema } from "effect";

/**
 * Whether a service can use its database.
 *
 * - `ok`: the database answered a read of a table its migrations create.
 * - `unreachable`: the service has a database, but connecting or the query
 *   failed, or it timed out.
 * - `none`: this service has no server Postgres. The desktop app reports it,
 *   and so does a deployed server stage before launch.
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

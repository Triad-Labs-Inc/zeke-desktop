import { HealthReport, type HealthReportEncoded } from "@zeke/shared";
import { DateTime, Effect, Schema } from "effect";

const encodeHealthReport = Schema.encodeEffect(HealthReport);

/** The desktop's HealthReport, encoded so it can cross IPC to the window. */
export const makeHealthReport: Effect.Effect<HealthReportEncoded> = Effect.gen(function* () {
  const checkedAt = yield* DateTime.now;
  return yield* encodeHealthReport({
    _tag: "HealthReport",
    service: "desktop",
    status: "ok",
    // The desktop app has no database of its own.
    database: "none",
    checkedAt,
  });
  // Encoding a report we just built cannot fail, so a failure here is a bug.
}).pipe(Effect.orDie);

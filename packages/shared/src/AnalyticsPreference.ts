import { Schema } from "effect";
import { currentUserPath } from "./CurrentUser.ts";

/**
 * `GET` whether the server may record product analytics about the signed-in
 * person (answers {@link AnalyticsPreference}: yes when they never chose),
 * and `PUT` it ({@link SaveAnalyticsPreferenceRequest}, with
 * `content-type: application/json`), answered with what was saved. It
 * belongs to the account: each device keeps its own switch too, and
 * `analyticsConsent.ts` says how the two meet.
 */
export const analyticsPreferencePath = `${currentUserPath}/analytics-preference`;

export const AnalyticsPreference = Schema.TaggedStruct("AnalyticsPreference", {
  enabled: Schema.Boolean,
});

export type AnalyticsPreference = typeof AnalyticsPreference.Type;

/** The JSON body of `PUT /api/me/analytics-preference`. Other fields are ignored. */
export const SaveAnalyticsPreferenceRequest = Schema.Struct({ enabled: Schema.Boolean });

export type SaveAnalyticsPreferenceRequest = typeof SaveAnalyticsPreferenceRequest.Type;

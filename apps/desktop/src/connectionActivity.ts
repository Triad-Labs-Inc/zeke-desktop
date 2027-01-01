import type { ConnectionActivityEntry, ConnectionFailureCode } from "@zeke/shared";

/**
 * Why a call to a connected app failed, in Zeke's own words alone. It is all that the activity
 * keeps beside the tool's name: what an agent sent, what the app answered and any address in it can
 * hold a secret, and no rule could tell. So `details` holds one of these or nothing.
 */
export const connectionFailures = [
  "signed_out",
  "unreachable",
  "tool_gone",
  /** The app got the call, and answered with an error. */
  "app_error",
] as const;
export type ConnectionFailure = (typeof connectionFailures)[number];

type Details = ConnectionActivityEntry["details"];

const label = "failure";

/** `null` for a refusal that says enough by its outcome. */
export const failureOfRefusal = (error: ConnectionFailureCode): ConnectionFailure | null =>
  error === "signed_out"
    ? "signed_out"
    : error === "unavailable"
      ? "unreachable"
      : error === "not_found"
        ? "tool_gone"
        : null;

export const detailsOfFailure = (failure: ConnectionFailure | null): Details =>
  failure === null ? [] : [{ label, value: failure }];

/** Anything else in there is dropped, so nothing but these is ever kept or shown. */
export const failureIn = (details: Details): ConnectionFailure | null => {
  const value = details.find((detail) => detail.label === label)?.value;
  return connectionFailures.find((failure) => failure === value) ?? null;
};

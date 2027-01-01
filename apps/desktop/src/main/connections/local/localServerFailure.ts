import type { ConnectionToolResponse } from "@zeke/shared";
import type { LocalServerRefusal } from "@zeke/shared/localServerRules";
import { Data } from "effect";

export const localServerFailureReasons = [
  "not_found",
  /** The thread may only read, and so starts nothing. */
  "read_only",
  /** Not for this workspace. */
  "not_granted",
  /** Never trusted, or no longer what was trusted. `refusal` may say what is in the way. */
  "needs_trust",
  /** Zeke has no value for `names`. */
  "missing_environment",
  /** Zeke can't keep the values typed for `names`. Nothing was saved. */
  "environment_not_kept",
  "too_many",
  /** It ended too often in a short time. It is tried again later, or when the person checks it. */
  "keeps_failing",
  /** It did not start, or not in time. `detail` may be what it said. */
  "not_started",
  /** It ran and ended, or was ended. */
  "ended",
] as const;
export type LocalServerFailureReason = (typeof localServerFailureReasons)[number];

/** Why a local server can't be used. Holds no value of a variable. */
export class LocalServerFailed extends Data.TaggedError("LocalServerFailed")<{
  readonly reason: LocalServerFailureReason;
  readonly names: ReadonlyArray<string>;
  /** The server's own words, for the person and never for an agent. */
  readonly detail: string | null;
  readonly refusal: LocalServerRefusal | null;
}> {}

export const localServerFailed = (
  reason: LocalServerFailureReason,
  more: Partial<Pick<LocalServerFailed, "names" | "detail" | "refusal">> = {},
): LocalServerFailed =>
  new LocalServerFailed({ names: [], detail: null, refusal: null, ...more, reason });

type Refused = Extract<ConnectionToolResponse, { readonly ok: false }>;

const answers: Readonly<Record<LocalServerFailureReason, readonly [Refused["error"], string]>> = {
  not_found: ["not_found", "This tool is no longer connected. Nothing was done."],
  read_only: ["not_allowed", "This thread may only read, so it can't use this. Nothing was done."],
  not_granted: ["not_allowed", "This tool isn't used in this workspace. Nothing was done."],
  needs_trust: [
    "not_allowed",
    "The person has to look at this local tool in Settings before it runs. Nothing was done.",
  ],
  missing_environment: [
    "unavailable",
    "This local tool needs a setting the person hasn't given yet. Nothing was done.",
  ],
  environment_not_kept: ["unavailable", "This local tool could not be set up. Nothing was done."],
  too_many: ["limit_exceeded", "Too many local tools are running. Nothing was done."],
  keeps_failing: ["unavailable", "This local tool keeps stopping. Nothing was done."],
  not_started: ["unavailable", "This local tool did not start. Nothing was done."],
  ended: ["unavailable", "This local tool has stopped. Nothing was done."],
};

/** What an agent is told of a call that never reached the server. */
export const refusedCall = ({ reason }: LocalServerFailed): Refused => {
  const [error, message] = answers[reason];
  return { ok: false, error, message };
};

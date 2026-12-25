import {
  type RunTarget,
  type StudioDocumentToolSchema,
  studioDocumentWriteTools,
} from "@zeke/shared";
import {
  type AgentOnThisComputer,
  whyCantOnlyRead,
  whyItMightNotAsk,
} from "../studio/readOnlyAgents.ts";
import type { AdapterApprovalOutcome, AdapterRunInput } from "./HarnessAdapter.ts";

/**
 * A run that may change nothing (a reviewer, in another thread's folder).
 *
 * Every adapter asks before each write, command and unknown tool in
 * `supervised`. Here the answer is always no, so nobody is asked, and no mode
 * or click can widen it. That alone holds no harness: each one also has things
 * it never asks about, which its adapter keeps from loading. Which agents that
 * was shown to work for is in `readOnlyAgents.ts`; no other may do such a run.
 */

export const readOnlyUnavailableCode = "read_only_unavailable";

export const readOnlyDenial: AdapterApprovalOutcome = {
  decision: "denied",
  decisionNote: "This thread may only read.",
};

export const readOnlyTarget = (target: RunTarget): RunTarget => ({
  ...target,
  options: { ...target.options, permissionMode: "supervised" },
});

/** The code of a run that can't be kept to asking, or to reading, on this agent. */
export const unheldCodeOf = (input: Pick<AdapterRunInput, "readOnly">): string =>
  input.readOnly === true ? readOnlyUnavailableCode : "own_setup_allows_too_much";

/** Ends a run this agent can't be kept to the limits of; `true` when it did. */
export const refuseUnheldRun = (
  input: Pick<AdapterRunInput, "readOnly" | "withoutOwnSetup" | "emitter">,
  agent: AgentOnThisComputer,
): boolean => {
  const reason =
    input.readOnly === true
      ? whyCantOnlyRead(agent)
      : input.withoutOwnSetup === true
        ? whyItMightNotAsk(agent)
        : null;
  if (reason === null) return false;
  input.emitter.emitTerminal({
    status: "failed",
    errorCode: unheldCodeOf(input),
    errorMessage: reason,
  });
  return true;
};

const writeTools: ReadonlySet<string> = new Set(Object.values(studioDocumentWriteTools));

/** Studio's document tools without those that save something, which main refuses too. */
export const readOnlyDocumentTools = (
  schemas: ReadonlyArray<StudioDocumentToolSchema>,
): ReadonlyArray<StudioDocumentToolSchema> => schemas.filter(({ name }) => !writeTools.has(name));

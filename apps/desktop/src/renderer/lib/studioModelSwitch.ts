import type {
  RunnerProviderCapability,
  RunTarget,
  StudioActivityItem,
  StudioMessage,
  StudioReasoningEffort,
  StudioRun,
} from "@zeke/shared";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import {
  modelLabelFor,
  studioModelKey,
  studioProviderLabels,
  studioReasoningChoices,
} from "./studioModels.ts";

/**
 * Pure, Effect-free timeline model-switch and cross-provider context-handoff
 * derivation for the Studio chat view.
 */

const effortLabels = new Map<StudioReasoningEffort, string>(
  studioReasoningChoices.map((choice) => [choice.value, choice.label]),
);

export const formatProviderModelLabel = (
  target: Pick<RunTarget, "provider" | "model">,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): string =>
  `${studioProviderLabels[target.provider]} · ${modelLabelFor(target.provider, target.model, capabilities)}`;

const formatEffortLabel = (effort: StudioReasoningEffort | undefined): string | null =>
  effort !== undefined ? (effortLabels.get(effort) ?? effort) : null;

/** "GPT-6.3 Astra High": a target's model, with its effort when one was chosen. */
export const studioTargetLabel = (
  target: RunTarget,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): string => {
  const model = modelLabelFor(target.provider, target.model, capabilities);
  const effort = formatEffortLabel(target.options.reasoningEffort);
  return effort === null ? model : `${model} ${effort}`;
};

export const formatSameProviderSwitchLabel = (
  previous: RunTarget,
  next: RunTarget,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): string | null => {
  if (previous.provider !== next.provider) {
    return null;
  }
  const modelChanged = previous.model !== next.model;
  const prevEffort = previous.options.reasoningEffort;
  const nextEffort = next.options.reasoningEffort;
  const effortChanged = prevEffort !== nextEffort;
  if (!modelChanged && !effortChanged) {
    return null;
  }

  const prevModelLabel = modelLabelFor(previous.provider, previous.model, capabilities);
  const nextModelLabel = modelLabelFor(next.provider, next.model, capabilities);
  const prevEffortLabel = formatEffortLabel(prevEffort);
  const nextEffortLabel = formatEffortLabel(nextEffort);

  if (modelChanged && effortChanged) {
    return `${studioTargetLabel(previous, capabilities)} → ${studioTargetLabel(next, capabilities)}`;
  }
  if (modelChanged) {
    return `${prevModelLabel} → ${nextModelLabel}`;
  }
  return `${prevEffortLabel ?? "Default"} → ${nextEffortLabel ?? "Default"}`;
};

export interface StudioContextHandoffMarker {
  readonly fromLabel: string;
  readonly toLabel: string;
}

export interface StudioTimelineSwitchState {
  readonly handoffByMessageId: ReadonlyMap<string, StudioContextHandoffMarker>;
  readonly sameProviderSwitchByMessageId: ReadonlyMap<string, string>;
  readonly pendingHandoff: StudioContextHandoffMarker | null;
  readonly hasMultipleModels: boolean;
}

const isEligibleSwitchBaselineRun = (
  run: StudioRun,
  runsWithAssistantOutput: ReadonlySet<string>,
  activitiesByRun?: Readonly<Record<string, ReadonlyArray<StudioActivityItem>>>,
): boolean => {
  if (run.status === "queued") {
    return false;
  }
  const hasActivities = (activitiesByRun?.[run.runId]?.length ?? 0) > 0;
  const hasPlan = run.plan !== null && run.plan.steps.length > 0;
  if (
    isTerminalRunStatus(run.status) &&
    run.status !== "completed" &&
    !runsWithAssistantOutput.has(run.runId) &&
    !hasActivities &&
    !hasPlan
  ) {
    return false;
  }
  return true;
};

export const findLastEligibleBaselineRun = (
  runs: ReadonlyArray<StudioRun>,
  messages: ReadonlyArray<StudioMessage>,
  activitiesByRun?: Readonly<Record<string, ReadonlyArray<StudioActivityItem>>>,
): StudioRun | null => {
  const runsWithAssistantOutput = new Set<string>();
  for (const message of messages) {
    if (
      message.role === "assistant" &&
      message.runId !== null &&
      message.content.trim().length > 0
    ) {
      runsWithAssistantOutput.add(message.runId);
    }
  }
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const run = runs[i];
    if (
      run !== undefined &&
      isEligibleSwitchBaselineRun(run, runsWithAssistantOutput, activitiesByRun)
    ) {
      return run;
    }
  }
  return null;
};

export const computeStudioTimelineSwitches = (input: {
  readonly runs: ReadonlyArray<StudioRun>;
  readonly messages: ReadonlyArray<StudioMessage>;
  readonly activitiesByRun?: Readonly<Record<string, ReadonlyArray<StudioActivityItem>>>;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly composerTarget: RunTarget;
  readonly hasActiveRun: boolean;
}): StudioTimelineSwitchState => {
  const { runs, messages, activitiesByRun, capabilities, composerTarget, hasActiveRun } = input;
  const runsWithAssistantOutput = new Set<string>();
  const firstMessageIdByRun = new Map<string, string>();
  const userMessageIdByRun = new Map<string, string>();

  for (const message of messages) {
    if (message.runId === null) {
      continue;
    }
    if (!firstMessageIdByRun.has(message.runId)) {
      firstMessageIdByRun.set(message.runId, message.messageId);
    }
    if (message.role === "user" && !userMessageIdByRun.has(message.runId)) {
      userMessageIdByRun.set(message.runId, message.messageId);
    }
    if (message.role === "assistant" && message.content.trim().length > 0) {
      runsWithAssistantOutput.add(message.runId);
    }
  }

  const handoffByMessageId = new Map<string, StudioContextHandoffMarker>();
  const sameProviderSwitchByMessageId = new Map<string, string>();
  const distinctTargetKeys = new Set<string>();
  let previousTarget: RunTarget | null = null;

  for (const run of runs) {
    if (!isEligibleSwitchBaselineRun(run, runsWithAssistantOutput, activitiesByRun)) {
      continue;
    }
    distinctTargetKeys.add(studioModelKey(run.target.provider, run.target.model));

    if (previousTarget !== null) {
      if (previousTarget.provider !== run.target.provider) {
        const anchorMessageId = firstMessageIdByRun.get(run.runId);
        if (anchorMessageId !== undefined) {
          handoffByMessageId.set(anchorMessageId, {
            fromLabel: formatProviderModelLabel(previousTarget, capabilities),
            toLabel: formatProviderModelLabel(run.target, capabilities),
          });
        }
      } else {
        const switchLabel = formatSameProviderSwitchLabel(previousTarget, run.target, capabilities);
        const userMessageId = userMessageIdByRun.get(run.runId);
        if (switchLabel !== null && userMessageId !== undefined) {
          sameProviderSwitchByMessageId.set(userMessageId, switchLabel);
        }
      }
    }

    previousTarget = run.target;
  }

  // Show the bottom pending divider ONLY when the next send will trigger a cross-provider
  // context handoff — never for same-provider model or reasoning-effort tweaks.
  const pendingHandoff: StudioContextHandoffMarker | null =
    !hasActiveRun && previousTarget !== null && previousTarget.provider !== composerTarget.provider
      ? {
          fromLabel: formatProviderModelLabel(previousTarget, capabilities),
          toLabel: formatProviderModelLabel(composerTarget, capabilities),
        }
      : null;

  return {
    handoffByMessageId,
    sameProviderSwitchByMessageId,
    pendingHandoff,
    hasMultipleModels: distinctTargetKeys.size > 1,
  };
};

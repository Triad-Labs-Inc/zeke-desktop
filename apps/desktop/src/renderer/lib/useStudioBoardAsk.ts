import type { RunnerProviderCapability, RunTarget, StudioProvider } from "@zeke/shared";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import { useMemo, useState } from "react";
import {
  buildRunTarget,
  clampPermissionModeForProvider,
  modelLabelFor,
  modelsForProvider,
  pickDefaultModelChoice,
  resolveEffectiveModelOptions,
} from "./studioModels.ts";
import { findLastEligibleBaselineRun } from "./studioModelSwitch.ts";
import { isStudioThreadSettled } from "./studioSettled.ts";
import { useStudioStore } from "./studioStore.ts";
import { newChatPermissionMode, type StudioStoreState } from "./studioStoreTypes.ts";

/**
 * Who a question about the open whiteboard goes to, and in which chat. It
 * starts with the agent of the chat beside the board, else the person's
 * usual one. A chat has one agent at work at a time, and keeps one agent's
 * words from another's, so a second at once, or another agent, gets a chat
 * of its own.
 */

export interface StudioBoardAgentChoice {
  readonly provider: StudioProvider;
  readonly modelLabel: string;
}

export interface StudioBoardAskTarget {
  /** The agents that can be asked now; none when none is set up. */
  readonly choices: ReadonlyArray<StudioBoardAgentChoice>;
  readonly chosen: StudioBoardAgentChoice | null;
  readonly choose: (provider: StudioProvider) => void;
  /** Whether the chat beside the board is at work, so this can wait for it. */
  readonly canWait: boolean;
  readonly waits: boolean;
  readonly setWaits: (waits: boolean) => void;
  /** The chat it goes to; `null` for a new one. */
  readonly chatId: string | null;
  readonly target: RunTarget | null;
  /** The usual agent, for how to set one up. */
  readonly usual: StudioProvider;
}

type Chosen = Pick<
  StudioStoreState,
  | "selectedProvider"
  | "selectedModel"
  | "selectedReasoningEffort"
  | "selectedModelOptions"
  | "stickyEfforts"
  | "stickyModelOptions"
  | "capabilities"
  | "defaultPermissionMode"
>;

/** The model `provider` is asked with: the one chosen in the message box, else its own default. */
const selectionFor = (provider: StudioProvider, state: Chosen) => {
  if (provider === state.selectedProvider) {
    return {
      provider,
      model: state.selectedModel,
      reasoningEffort: state.selectedReasoningEffort,
      extra: state.selectedModelOptions,
    };
  }
  const choice = pickDefaultModelChoice(modelsForProvider(provider, state.capabilities));
  const model = choice?.model ?? "";
  const resolved = resolveEffectiveModelOptions({
    choice,
    stickyOptions: state.stickyModelOptions,
    stickyEfforts: state.stickyEfforts,
  });
  return {
    provider,
    model,
    reasoningEffort: resolved.reasoningEffort,
    extra: resolved.extra,
  };
};

const readyOf = (
  capabilities: ReadonlyArray<RunnerProviderCapability>,
  selected: StudioProvider,
  isProbing: boolean,
): ReadonlyArray<StudioProvider> =>
  capabilities.length === 0
    ? // The first check has not answered: the message box can send by now, too.
      isProbing
      ? [selected]
      : []
    : capabilities.filter(({ status }) => status === "ready").map(({ provider }) => provider);

export const useStudioBoardAsk = (): StudioBoardAskTarget => {
  const selectedProvider = useStudioStore((s) => s.selectedProvider);
  const selectedModel = useStudioStore((s) => s.selectedModel);
  const selectedReasoningEffort = useStudioStore((s) => s.selectedReasoningEffort);
  const selectedModelOptions = useStudioStore((s) => s.selectedModelOptions);
  const selectedPermissionMode = useStudioStore((s) => s.selectedPermissionMode);
  const defaultPermissionMode = useStudioStore((s) => s.defaultPermissionMode);
  const stickyEfforts = useStudioStore((s) => s.stickyEfforts);
  const stickyModelOptions = useStudioStore((s) => s.stickyModelOptions);
  const capabilities = useStudioStore((s) => s.capabilities);
  const isProbing = useStudioStore(
    (s) => s.runnerPhase !== "circuit_open" && s.runnerPhase !== "stopped",
  );
  // A settled thread takes no work, so what is asked beside one starts a new thread.
  const beside = useStudioStore((s) =>
    s.activeView !== "chats" || isStudioThreadSettled(s, s.selectedChatId)
      ? null
      : s.selectedChatId,
  );
  const isBusy = useStudioStore((s) =>
    s.activeRuns.some(({ chatId, status }) => chatId === beside && !isTerminalRunStatus(status)),
  );
  /** The agent whose words the chat beside the board holds; `null` before any. */
  const chatProvider = useStudioStore((s) => {
    if (beside === null) return null;
    const page = s.chatPages[beside];
    if (page === undefined) {
      const known = s.chats.find(({ chat }) => chat.chatId === beside);
      return known?.chat.lastTarget?.provider ?? null;
    }
    const answered = findLastEligibleBaselineRun(page.runs, page.messages, page.activities);
    const active = page.runs.findLast(({ status }) => !isTerminalRunStatus(status));
    return (active ?? answered)?.target.provider ?? null;
  });
  const [picked, choose] = useState<StudioProvider | null>(null);
  const [wantsToWait, setWaits] = useState(false);

  return useMemo(() => {
    const state: Chosen = {
      selectedProvider,
      selectedModel,
      selectedReasoningEffort,
      selectedModelOptions,
      stickyEfforts,
      stickyModelOptions,
      capabilities,
      defaultPermissionMode,
    };
    const ready = readyOf(capabilities, selectedProvider, isProbing);
    const choices = ready.map((provider) => ({
      provider,
      modelLabel: modelLabelFor(provider, selectionFor(provider, state).model, capabilities),
    }));
    const chosen =
      [picked, chatProvider, selectedProvider]
        .map((provider) => choices.find((choice) => choice.provider === provider))
        .find((choice) => choice !== undefined) ??
      choices[0] ??
      null;
    const isChatsOwn =
      beside !== null &&
      chosen !== null &&
      (chatProvider === null || chatProvider === chosen.provider);
    const canWait = isChatsOwn && isBusy;
    const waits = canWait && wantsToWait;
    const chatId = isChatsOwn && (!isBusy || waits) ? beside : null;
    const permissionMode =
      chatId !== null && chosen !== null
        ? clampPermissionModeForProvider(selectedPermissionMode, chosen.provider, capabilities)
        : newChatPermissionMode(state, chosen?.provider);
    const target =
      chosen === null
        ? null
        : buildRunTarget(selectionFor(chosen.provider, state), permissionMode, capabilities);
    return {
      choices,
      chosen,
      choose,
      canWait,
      waits,
      setWaits,
      chatId,
      target,
      usual: selectedProvider,
    };
  }, [
    selectedProvider,
    selectedModel,
    selectedReasoningEffort,
    selectedModelOptions,
    selectedPermissionMode,
    defaultPermissionMode,
    stickyEfforts,
    stickyModelOptions,
    capabilities,
    isProbing,
    beside,
    isBusy,
    chatProvider,
    picked,
    wantsToWait,
  ]);
};

import type { StudioChat, StudioRun } from "@zeke/shared";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import type { StudioChatSummary } from "../src/studioIpc.ts";

/** Made-up threads inside threads, for tests of what the window makes of them. */

const baseMs = Date.UTC(2026, 0, 5, 9);

/** An instant `minute` minutes into the made-up day. */
export const minuteOf = (minute: number): string =>
  new Date(baseMs + minute * 60_000).toISOString();

export interface FakeThread extends Partial<Omit<StudioChatSummary, "chat">> {
  readonly id: string;
  /** The thread it is inside; missing for a main one. */
  readonly parent?: string;
  readonly root?: string | null;
  /** Minutes into the day it was started and last changed. */
  readonly started?: number;
  readonly changed?: number;
  readonly chat?: Partial<StudioChat>;
}

export const fakeThread = ({
  id,
  parent,
  root,
  started = 0,
  changed = started,
  chat,
  ...summary
}: FakeThread): StudioChatSummary => ({
  activeRunStatus: null,
  pendingApprovalCount: 0,
  hasInterruptedRun: summary.lastRunStatus === "interrupted",
  ...summary,
  chat: {
    chatId: id,
    title: id,
    titleSource: "auto",
    ...topLevelStudioChatPlace,
    parentChatId: parent ?? null,
    rootChatId: root ?? parent ?? null,
    projectId: null,
    codebaseId: null,
    executionMode: "project_only",
    worktreePath: null,
    worktreeBranch: null,
    status: "active",
    workDir: null,
    draftText: "",
    lastTarget: null,
    createdAt: minuteOf(started),
    updatedAt: minuteOf(changed),
    deletedAt: null,
    ...chat,
  },
});

export const running = { activeRunStatus: "running", lastRunStatus: "running" } as const;
export const completed = { lastRunStatus: "completed" } as const;
export const asksPerson = {
  lastRunStatus: "completed",
  mail: { questionsForPerson: 1, hasPending: false, awaitsThread: false, hasPausedMessage: false },
} as const;

/** It wrote to another thread, and that waits for the person to say whether to keep going. */
export const pausedBetween = {
  lastRunStatus: "completed",
  mail: { questionsForPerson: 0, hasPending: false, awaitsThread: false, hasPausedMessage: true },
} as const;

export const fakeRun = (chatId: string, status: StudioRun["status"] = "running"): StudioRun => ({
  runId: `run-${chatId}`,
  chatId,
  userMessageId: "m",
  assistantMessageId: null,
  clientRequestId: `req-${chatId}`,
  requestHash: "h",
  target: {
    providerInstanceId: "claude-code:default",
    provider: "claude-code",
    model: "m",
    options: { permissionMode: "supervised" },
  },
  origin: "delegation",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status,
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: minuteOf(0),
  startedAt: status === "queued" ? null : minuteOf(0),
  finishedAt: null,
  suspendedAt: null,
});

import type {
  StudioActivityItem,
  StudioActivityKind,
  StudioPlan,
  StudioPlanStep,
} from "@zeke/shared";
import {
  clampStudioId,
  clampStudioTitle,
  isRecord,
  normalizePlanStepStatus,
} from "./adapterUtils.ts";

/**
 * Pure stream-state helpers for `claudeCodeAdapter.ts`:
 * - Normalizes `TodoWrite` / `TaskCreate` / `TaskUpdate` into `StudioPlan`.
 * - Tracks per-attempt text turn boundaries so multi-turn replies (including
 *   background-task follow-up turns) separate cleanly with a blank line.
 * - Tracks `tool_use` / `tool_result` / `task_started` / `task_updated` /
 *   `task_notification` activity transitions so completed tools never stay
 *   stuck spinning in `Activity history`.
 */

export const extractClaudePlanFromToolUse = (
  toolName: string,
  toolInput: unknown,
  existingSteps: ReadonlyArray<StudioPlanStep>,
): StudioPlan | null => {
  if (!isRecord(toolInput)) {
    return null;
  }
  const now = new Date().toISOString();
  if (toolName === "TodoWrite" && Array.isArray(toolInput.todos)) {
    const steps: Array<StudioPlanStep> = [];
    for (let i = 0; i < toolInput.todos.length; i += 1) {
      const item: unknown = toolInput.todos[i];
      if (!isRecord(item)) {
        continue;
      }
      const rawLabel =
        typeof item.content === "string"
          ? item.content
          : typeof item.title === "string"
            ? item.title
            : "";
      if (rawLabel.trim().length === 0) {
        continue;
      }
      steps.push({
        id: clampStudioId(item.id, `todo-${i + 1}`),
        label: clampStudioTitle(rawLabel, `Step ${i + 1}`),
        status: normalizePlanStepStatus(item.status),
      });
    }
    return steps.length > 0 ? { updatedAt: now, steps } : null;
  }

  if (toolName === "TaskCreate") {
    const subject = typeof toolInput.subject === "string" ? toolInput.subject.trim() : "";
    if (subject.length === 0) {
      return null;
    }
    const id = clampStudioId(toolInput.taskId, `task-${existingSteps.length + 1}`);
    return {
      updatedAt: now,
      steps: [
        ...existingSteps,
        { id, label: clampStudioTitle(subject, "Task"), status: "pending" },
      ],
    };
  }

  if (toolName === "TaskUpdate") {
    const taskId = typeof toolInput.taskId === "string" ? toolInput.taskId : "";
    if (taskId.length === 0 || existingSteps.length === 0) {
      return null;
    }
    const status =
      typeof toolInput.status === "string" ? normalizePlanStepStatus(toolInput.status) : undefined;
    const updated = existingSteps.map((step) =>
      step.id === taskId
        ? {
            ...step,
            ...(typeof toolInput.subject === "string" && toolInput.subject.trim().length > 0
              ? { label: clampStudioTitle(toolInput.subject, step.label) }
              : {}),
            ...(status !== undefined ? { status } : {}),
          }
        : step,
    );
    return { updatedAt: now, steps: updated };
  }

  return null;
};

interface TrackedClaudeActivity {
  item: StudioActivityItem;
  backgrounded: boolean;
  completedByToolResult: boolean;
  settledByTaskNotification: boolean;
}

export interface ClaudeAttemptStreamTracker {
  readonly emitText: (text: string) => boolean;
  readonly markTurnBoundary: () => void;
  readonly recordToolUse: (params: {
    readonly id: string;
    readonly kind: StudioActivityKind;
    readonly title: string;
    readonly backgrounded: boolean;
  }) => void;
  readonly recordToolProgress: (params: {
    readonly id: string;
    readonly kind: StudioActivityKind;
    readonly title: string;
  }) => void;
  readonly recordToolResult: (toolUseId: string, isError: boolean) => void;
  readonly recordTaskStarted: (params: {
    readonly taskId: string;
    readonly toolUseId: string | null;
    readonly description: string;
    readonly isBackgrounded: boolean;
    readonly ambient: boolean;
  }) => void;
  readonly recordTaskUpdated: (params: {
    readonly taskId: string;
    readonly isBackgrounded: boolean;
    readonly status: string | null;
  }) => void;
  readonly recordTaskNotification: (params: {
    readonly taskId: string;
    readonly toolUseId: string | null;
    readonly status: string;
  }) => void;
  readonly finalizeRunningActivities: (finalStatus: "completed" | "failed") => void;
}

const clampNewlineCount = (count: number): 0 | 1 | 2 => (count >= 2 ? 2 : count === 1 ? 1 : 0);

const leadingNewlineCount = (text: string): 0 | 1 | 2 => {
  if (text.startsWith("\n\n")) {
    return 2;
  }
  if (text.startsWith("\n")) {
    return 1;
  }
  return 0;
};

const nextTrailingNewlineCount = (previous: 0 | 1 | 2, text: string): 0 | 1 | 2 => {
  if (text.endsWith("\n\n")) {
    return 2;
  }
  if (text === "\n") {
    return clampNewlineCount(previous + 1);
  }
  if (text.endsWith("\n")) {
    return 1;
  }
  return 0;
};

const isTerminalTaskStatus = (status: string | null): boolean =>
  status === "completed" || status === "failed" || status === "killed" || status === "stopped";

export const createClaudeAttemptStreamTracker = (callbacks: {
  readonly emitTextDelta: (delta: string) => void;
  readonly emitActivity: (item: StudioActivityItem) => void;
}): ClaudeAttemptStreamTracker => {
  let emittedText = false;
  let lastTrailingNewlines: 0 | 1 | 2 = 0;
  let needsParagraphBreak = false;

  const activities = new Map<string, TrackedClaudeActivity>();
  const taskIdToActivityId = new Map<string, string>();

  const emitUpdatedActivity = (
    entry: TrackedClaudeActivity,
    nextStatus: "running" | "completed" | "failed",
  ) => {
    const { finishedAt: _previousFinishedAt, ...base } = entry.item;
    const nextItem: StudioActivityItem =
      nextStatus === "running"
        ? { ...base, status: "running" }
        : { ...base, status: nextStatus, finishedAt: new Date().toISOString() };
    entry.item = nextItem;
    callbacks.emitActivity(nextItem);
  };

  const resolveTaskActivity = (
    taskId: string,
    toolUseId: string | null,
  ): TrackedClaudeActivity | undefined => {
    if (toolUseId !== null && toolUseId.trim().length > 0) {
      const byToolUse = activities.get(clampStudioId(toolUseId));
      if (byToolUse !== undefined) {
        return byToolUse;
      }
    }
    const mappedId = taskIdToActivityId.get(taskId);
    return mappedId !== undefined ? activities.get(mappedId) : undefined;
  };

  return {
    emitText: (text) => {
      if (text.length === 0) {
        return false;
      }
      let separatorLen: 0 | 1 | 2 = 0;
      if (needsParagraphBreak && emittedText) {
        const existingBreaks = Math.min(2, lastTrailingNewlines + leadingNewlineCount(text));
        if (existingBreaks === 0) {
          separatorLen = 2;
          callbacks.emitTextDelta("\n\n");
        } else if (existingBreaks === 1) {
          separatorLen = 1;
          callbacks.emitTextDelta("\n");
        }
      }
      needsParagraphBreak = false;
      emittedText = true;
      const beforeText = clampNewlineCount(lastTrailingNewlines + separatorLen);
      lastTrailingNewlines = nextTrailingNewlineCount(beforeText, text);
      callbacks.emitTextDelta(text);
      return true;
    },

    markTurnBoundary: () => {
      if (emittedText) {
        needsParagraphBreak = true;
      }
    },

    recordToolUse: ({ id, kind, title, backgrounded }) => {
      if (emittedText) {
        needsParagraphBreak = true;
      }
      const existing = activities.get(id);
      if (existing !== undefined && existing.settledByTaskNotification) {
        return;
      }
      const item: StudioActivityItem = {
        id,
        kind,
        title,
        status: "running",
        startedAt: existing?.item.startedAt ?? new Date().toISOString(),
      };
      activities.set(id, {
        item,
        backgrounded: (existing?.backgrounded ?? false) || backgrounded,
        completedByToolResult: false,
        settledByTaskNotification: false,
      });
      callbacks.emitActivity(item);
    },

    recordToolProgress: ({ id, kind, title }) => {
      // Never resurrect a settled tool or spam identical running rows into SQLite `run_events`.
      if (activities.has(id)) {
        return;
      }
      const item: StudioActivityItem = {
        id,
        kind,
        title,
        status: "running",
        startedAt: new Date().toISOString(),
      };
      activities.set(id, {
        item,
        backgrounded: false,
        completedByToolResult: false,
        settledByTaskNotification: false,
      });
      callbacks.emitActivity(item);
    },

    recordToolResult: (toolUseId, isError) => {
      const id = clampStudioId(toolUseId);
      const entry = activities.get(id);
      if (entry === undefined || entry.item.status !== "running") {
        return;
      }
      if (entry.backgrounded && !isError) {
        // Placeholder `tool_result` for a backgrounded command/subagent; `task_notification` settles it.
        return;
      }
      entry.completedByToolResult = !isError;
      emitUpdatedActivity(entry, isError ? "failed" : "completed");
    },

    recordTaskStarted: ({ taskId, toolUseId, description, isBackgrounded, ambient }) => {
      const activityId =
        toolUseId !== null && toolUseId.trim().length > 0
          ? clampStudioId(toolUseId)
          : clampStudioId(taskId);
      taskIdToActivityId.set(taskId, activityId);

      const existing = activities.get(activityId);
      if (existing !== undefined) {
        existing.backgrounded = existing.backgrounded || isBackgrounded;
        if (
          existing.backgrounded &&
          existing.completedByToolResult &&
          !existing.settledByTaskNotification &&
          existing.item.status === "completed"
        ) {
          // Handle the race where the placeholder `tool_result` arrived before `task_started`.
          existing.completedByToolResult = false;
          emitUpdatedActivity(existing, "running");
        }
        return;
      }

      if (ambient) {
        return;
      }
      const item: StudioActivityItem = {
        id: activityId,
        kind: "tool",
        title: clampStudioTitle(description, "Background task"),
        status: "running",
        startedAt: new Date().toISOString(),
      };
      activities.set(activityId, {
        item,
        backgrounded: isBackgrounded,
        completedByToolResult: false,
        settledByTaskNotification: false,
      });
      callbacks.emitActivity(item);
    },

    recordTaskUpdated: ({ taskId, isBackgrounded, status }) => {
      const activityId = taskIdToActivityId.get(taskId);
      if (activityId === undefined) {
        return;
      }
      const entry = activities.get(activityId);
      if (entry === undefined || entry.settledByTaskNotification) {
        return;
      }
      if (isTerminalTaskStatus(status)) {
        entry.settledByTaskNotification = true;
        entry.completedByToolResult = false;
        emitUpdatedActivity(entry, status === "completed" ? "completed" : "failed");
        return;
      }
      if (!isBackgrounded) {
        return;
      }
      entry.backgrounded = true;
      if (entry.completedByToolResult && entry.item.status === "completed") {
        entry.completedByToolResult = false;
        emitUpdatedActivity(entry, "running");
      }
    },

    recordTaskNotification: ({ taskId, toolUseId, status }) => {
      const entry = resolveTaskActivity(taskId, toolUseId);
      if (entry === undefined || entry.settledByTaskNotification) {
        return;
      }
      if (entry.item.status !== "running" && !entry.completedByToolResult) {
        return;
      }
      entry.settledByTaskNotification = true;
      entry.completedByToolResult = false;
      emitUpdatedActivity(entry, status === "completed" ? "completed" : "failed");
    },

    finalizeRunningActivities: (finalStatus) => {
      for (const entry of activities.values()) {
        if (entry.item.status === "running") {
          emitUpdatedActivity(entry, finalStatus);
        }
      }
    },
  };
};

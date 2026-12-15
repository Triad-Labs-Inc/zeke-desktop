import type {
  StudioActivityItem,
  StudioActivityKind,
  StudioPlan,
  StudioPlanStep,
} from "@zeke/shared";
import { canonicalStudioActivityId } from "@zeke/shared/studioState";
import {
  appendActivityDetailSuffix,
  clampActivityDetail,
  clampStudioId,
  clampStudioTitle,
  firstSingleLine,
  isRecord,
  maxStudioActivityInlineChars,
  normalizePlanStepStatus,
} from "./adapterUtils.ts";

/**
 * Pure stream-state helpers for `claudeCodeAdapter.ts`:
 * - Normalizes `TodoWrite` / `TaskCreate` / `TaskUpdate` into `StudioPlan`.
 * - Formats human-readable activity `title` + `detail` for Bash, file, search,
 *   web, skill, subagent, and MCP tools so users can see what is running.
 * - Coalesces periodic `-heartbeat-<n>` IDs onto their parent `tool_use_id`.
 * - Tracks per-attempt text turn boundaries and activity completion transitions.
 */

export const claudeFileCreateOrWriteTools: ReadonlySet<string> = new Set(["Write", "NotebookEdit"]);
export const claudeFileEditTools: ReadonlySet<string> = new Set(["Edit", "MultiEdit"]);
const pathInputKeys: ReadonlyArray<string> = [
  "file_path",
  "path",
  "notebook_path",
  "target_file",
  "filename",
];

export const extractClaudeTargetPathField = (
  toolInput: Record<string, unknown>,
): { readonly key: string; readonly value: string } | null => {
  for (const key of pathInputKeys) {
    const val = toolInput[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return { key, value: val };
    }
  }
  return null;
};

export const claudeActivityKindForTool = (toolName: string): StudioActivityKind => {
  if (toolName === "Bash" || toolName === "Shell") {
    return "command";
  }
  if (
    toolName === "Read" ||
    toolName === "LS" ||
    claudeFileCreateOrWriteTools.has(toolName) ||
    claudeFileEditTools.has(toolName)
  ) {
    return "file";
  }
  if (toolName === "Glob" || toolName === "Grep") {
    return "search";
  }
  if (toolName === "WebSearch" || toolName === "WebFetch") {
    return "web";
  }
  return "tool";
};

const readTrimmedString = (obj: Record<string, unknown>, key: string): string => {
  const value = obj[key];
  return typeof value === "string" ? value.trim() : "";
};

export const describeClaudeToolActivity = (
  toolName: string,
  toolInput: unknown,
  targetPath: string | null,
): { readonly title: string; readonly detail: string | null } => {
  const input = isRecord(toolInput) ? toolInput : null;

  if (toolName === "Bash" || toolName === "Shell") {
    const description = input !== null ? readTrimmedString(input, "description") : "";
    const command = input !== null ? readTrimmedString(input, "command") : "";
    if (description.length > 0) {
      return {
        title: clampStudioTitle(`${toolName} · ${firstSingleLine(description)}`, toolName),
        detail: command.length > 0 ? clampActivityDetail(command) : null,
      };
    }
    if (command.length > 0) {
      const compact = firstSingleLine(command);
      const needsDetail = command.includes("\n") || command.length > maxStudioActivityInlineChars;
      return {
        title: clampStudioTitle(`${toolName} · ${compact}`, toolName),
        detail: needsDetail ? clampActivityDetail(command) : null,
      };
    }
    return { title: toolName, detail: null };
  }

  if (toolName === "Grep" || toolName === "Glob") {
    const pattern = input !== null ? readTrimmedString(input, "pattern") : "";
    const scopePath = targetPath ?? (input !== null ? readTrimmedString(input, "path") : "");
    if (pattern.length > 0) {
      return {
        title: clampStudioTitle(`${toolName} · ${firstSingleLine(pattern)}`, toolName),
        detail: scopePath.length > 0 ? clampActivityDetail(scopePath) : null,
      };
    }
  }

  if (toolName === "WebSearch") {
    const query = input !== null ? readTrimmedString(input, "query") : "";
    if (query.length > 0) {
      return {
        title: clampStudioTitle(`WebSearch · ${firstSingleLine(query)}`, toolName),
        detail: null,
      };
    }
  }

  if (toolName === "WebFetch") {
    const url = input !== null ? readTrimmedString(input, "url") : "";
    if (url.length > 0) {
      return {
        title: clampStudioTitle(`WebFetch · ${firstSingleLine(url)}`, toolName),
        detail: null,
      };
    }
  }

  if (toolName === "Skill") {
    const skill = input !== null ? readTrimmedString(input, "skill") : "";
    const args = input !== null ? readTrimmedString(input, "args") : "";
    if (skill.length > 0) {
      return {
        title: clampStudioTitle(`Skill · ${firstSingleLine(skill)}`, toolName),
        detail: args.length > 0 ? clampActivityDetail(args) : null,
      };
    }
  }

  if (toolName === "Agent" || toolName === "Task") {
    const description = input !== null ? readTrimmedString(input, "description") : "";
    const subagent = input !== null ? readTrimmedString(input, "subagent_type") : "";
    const prefix = subagent.length > 0 ? subagent : toolName;
    if (description.length > 0) {
      return {
        title: clampStudioTitle(`${prefix} · ${firstSingleLine(description)}`, prefix),
        detail: null,
      };
    }
  }

  if (targetPath !== null && targetPath.trim().length > 0) {
    return {
      title: clampStudioTitle(`${toolName} ${targetPath.trim()}`, toolName),
      detail: null,
    };
  }

  if (input !== null) {
    for (const key of ["description", "command", "query", "url", "pattern", "title", "name"]) {
      const value = readTrimmedString(input, key);
      if (value.length > 0) {
        return {
          title: clampStudioTitle(`${toolName} · ${firstSingleLine(value)}`, toolName),
          detail:
            value.includes("\n") || value.length > maxStudioActivityInlineChars
              ? clampActivityDetail(value)
              : null,
        };
      }
    }
  }

  return { title: clampStudioTitle(toolName, "Tool call"), detail: null };
};

export const extractClaudeToolResultError = (content: unknown): string | null => {
  if (typeof content === "string") {
    const line = firstSingleLine(content, 200);
    return line.length > 0 ? line : null;
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
        const line = firstSingleLine(part.text, 200);
        if (line.length > 0) {
          return line;
        }
      }
    }
  }
  return null;
};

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
    readonly id: unknown;
    readonly kind: StudioActivityKind;
    readonly title: string;
    readonly detail?: string | null;
    readonly backgrounded: boolean;
  }) => void;
  readonly recordToolProgress: (params: {
    readonly id: unknown;
    readonly kind: StudioActivityKind;
    readonly title: string;
  }) => void;
  readonly recordToolResult: (toolUseId: string, isError: boolean, content?: unknown) => void;
  readonly recordTaskStarted: (params: {
    readonly taskId: string;
    readonly toolUseId: string | null;
    readonly description: string;
    readonly isBackgrounded: boolean;
    readonly ambient: boolean;
  }) => void;
  readonly recordTaskProgress: (params: {
    readonly taskId: string;
    readonly toolUseId: string | null;
    readonly summary: string | null;
    readonly description: string;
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

/** Strips `-heartbeat-<n>` BEFORE clamping to 128 chars so long parent IDs still coalesce. */
const normalizeActivityId = (raw: unknown, fallback?: string): string => {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      return clampStudioId(canonicalStudioActivityId(trimmed), fallback);
    }
  }
  return clampStudioId(raw, fallback);
};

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
    nextDetail?: string | null,
  ) => {
    const { finishedAt: _previousFinishedAt, ...base } = entry.item;
    const resolvedDetail = nextDetail !== undefined ? nextDetail : (entry.item.detail ?? null);
    const nextItem: StudioActivityItem =
      nextStatus === "running"
        ? {
            ...base,
            ...(resolvedDetail !== null ? { detail: resolvedDetail } : {}),
            status: "running",
          }
        : {
            ...base,
            ...(resolvedDetail !== null ? { detail: resolvedDetail } : {}),
            status: nextStatus,
            finishedAt: new Date().toISOString(),
          };
    entry.item = nextItem;
    callbacks.emitActivity(nextItem);
  };

  const resolveTaskActivity = (
    taskId: string,
    toolUseId: string | null,
  ): TrackedClaudeActivity | undefined => {
    if (toolUseId !== null && toolUseId.trim().length > 0) {
      const byToolUse = activities.get(normalizeActivityId(toolUseId));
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

    recordToolUse: ({ id: rawId, kind, title, detail, backgrounded }) => {
      if (emittedText) {
        needsParagraphBreak = true;
      }
      const id = normalizeActivityId(rawId);
      const existing = activities.get(id);
      if (existing !== undefined && existing.settledByTaskNotification) {
        return;
      }
      const normalizedDetail =
        detail !== undefined && detail !== null
          ? clampActivityDetail(detail)
          : (existing?.item.detail ?? null);
      const item: StudioActivityItem = {
        id,
        kind,
        title,
        ...(normalizedDetail !== null ? { detail: normalizedDetail } : {}),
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

    recordToolProgress: ({ id: rawId, kind, title }) => {
      const id = normalizeActivityId(rawId);
      // Coalesce periodic `-heartbeat-<n>` updates onto the parent tool call and never
      // resurrect settled tools or spam duplicate running rows into SQLite `run_events`.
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

    recordToolResult: (toolUseId, isError, content) => {
      const id = normalizeActivityId(toolUseId);
      const entry = activities.get(id);
      if (entry === undefined || entry.item.status !== "running") {
        return;
      }
      if (entry.backgrounded && !isError) {
        // Placeholder `tool_result` for a backgrounded command/subagent; `task_notification` settles it.
        return;
      }
      entry.completedByToolResult = !isError;
      let nextDetail: string | null | undefined;
      if (isError) {
        const errorExcerpt = extractClaudeToolResultError(content);
        if (errorExcerpt !== null) {
          const existingDetail = entry.item.detail ?? null;
          nextDetail =
            existingDetail !== null
              ? appendActivityDetailSuffix(existingDetail, `Error: ${errorExcerpt}`)
              : clampActivityDetail(errorExcerpt);
        }
      }
      emitUpdatedActivity(entry, isError ? "failed" : "completed", nextDetail);
    },

    recordTaskStarted: ({ taskId, toolUseId, description, isBackgrounded, ambient }) => {
      const activityId =
        toolUseId !== null && toolUseId.trim().length > 0
          ? normalizeActivityId(toolUseId)
          : normalizeActivityId(taskId);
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

    recordTaskProgress: ({ taskId, toolUseId, summary, description }) => {
      const entry = resolveTaskActivity(taskId, toolUseId);
      if (entry === undefined || entry.item.status !== "running") {
        return;
      }
      const candidate =
        summary !== null && summary.trim().length > 0
          ? clampActivityDetail(summary)
          : clampActivityDetail(description);
      if (candidate === null || candidate === (entry.item.detail ?? null)) {
        return;
      }
      emitUpdatedActivity(entry, "running", candidate);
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

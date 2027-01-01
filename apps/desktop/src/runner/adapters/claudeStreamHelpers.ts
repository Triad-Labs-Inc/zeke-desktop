import type {
  StudioActivityItem,
  StudioActivityKind,
  StudioPlan,
  StudioPlanStep,
} from "@zeke/shared";
import { canonicalStudioActivityId } from "@zeke/shared/studioState";
import type { AdapterToolCall } from "../HarnessAdapter.ts";
import {
  appToolTitle,
  appendActivityDetailSuffix,
  clampActivityDetail,
  clampStudioId,
  clampStudioTitle,
  firstSingleLine,
  isRecord,
  maxStudioActivityInlineChars,
  normalizePlanStepStatus,
} from "./adapterUtils.ts";
import { makeParagraphBreakTracker } from "./paragraphBreaks.ts";

/**
 * Pure stream-state helpers and SDK message router for `claudeCodeAdapter.ts`:
 * - Resolves authoritative and auxiliary path keys per Claude tool so write/read
 *   policy checks cannot be bypassed by multi-key path confusion.
 * - Normalizes `TodoWrite` / `TaskCreate` / `TaskUpdate` into `StudioPlan`.
 * - Formats human-readable activity `title` + `detail` for Bash, file, search,
 *   web, skill, subagent, and MCP tools so users can see what is running.
 * - Coalesces periodic `-heartbeat-<n>` IDs onto their parent `tool_use_id`.
 * - Tracks per-attempt text turn boundaries and activity completion transitions.
 */

export const claudeFileCreateOrWriteTools: ReadonlySet<string> = new Set(["Write", "NotebookEdit"]);
export const claudeFileEditTools: ReadonlySet<string> = new Set(["Edit", "MultiEdit"]);

export interface ClaudePathField {
  readonly key: string;
  readonly value: string;
}

const pathInputKeys: ReadonlyArray<string> = [
  "file_path",
  "path",
  "notebook_path",
  "target_file",
  "filename",
];

const authoritativePathKeyForTool = (toolName: string): string | null => {
  switch (toolName) {
    case "NotebookEdit":
      return "notebook_path";
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "Read":
      return "file_path";
    case "Glob":
    case "Grep":
    case "LS":
      return "path";
    default:
      return null;
  }
};

/**
 * Extracts a tool's authoritative target path field plus any auxiliary path-like
 * fields present in `toolInput`, preventing multi-key decoy bypasses.
 */
export const extractClaudePathFields = (
  toolName: string,
  toolInput: Record<string, unknown>,
): {
  readonly primary: ClaudePathField | null;
  readonly extras: ReadonlyArray<ClaudePathField>;
  readonly all: ReadonlyArray<ClaudePathField>;
} => {
  const authoritativeKey = authoritativePathKeyForTool(toolName);
  const found: Array<ClaudePathField> = [];
  for (const key of pathInputKeys) {
    const val = toolInput[key];
    if (typeof val === "string" && val.trim().length > 0) {
      found.push({ key, value: val });
    }
  }
  if (authoritativeKey !== null) {
    const primary = found.find((field) => field.key === authoritativeKey) ?? null;
    const extras = found.filter((field) => field.key !== authoritativeKey);
    return { primary, extras, all: found };
  }
  const [primary = null, ...extras] = found;
  return { primary, extras, all: found };
};

export const extractClaudeTargetPathField = (
  toolInput: Record<string, unknown>,
  toolName = "",
): ClaudePathField | null => extractClaudePathFields(toolName, toolInput).primary;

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

  // How Claude Code loads the tools it was given; its argument is their raw names.
  if (toolName === "ToolSearch") {
    return { title: "Looked up its tools", detail: null };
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

const nextProvisionalTaskId = (existingSteps: ReadonlyArray<StudioPlanStep>): string => {
  const used = new Set(existingSteps.map((step) => step.id));
  let index = existingSteps.length + 1;
  while (used.has(`task-${index}`)) {
    index += 1;
  }
  return `task-${index}`;
};

const readIdField = (record: Record<string, unknown>): string | null => {
  const candidates: ReadonlyArray<unknown> = [
    isRecord(record.task) ? record.task.id : undefined,
    record.taskId,
    record.task_id,
    record.id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return clampStudioId(candidate);
    }
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return clampStudioId(String(candidate));
    }
  }
  return null;
};

/**
 * Extracts the server-assigned task ID from a `TaskCreate` `tool_result`
 * (`SDKUserMessage.tool_use_result` or JSON/text `tool_result.content`).
 */
export const extractClaudeTaskCreateResultId = (
  toolUseResult: unknown,
  content: unknown,
): string | null => {
  if (isRecord(toolUseResult)) {
    const structured = readIdField(toolUseResult);
    if (structured !== null) {
      return structured;
    }
  }
  const textParts: Array<string> = [];
  if (typeof content === "string") {
    textParts.push(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
        textParts.push(part.text);
      }
    }
  }
  for (const rawText of textParts) {
    const text = rawText.trim();
    if (text.length === 0) {
      continue;
    }
    if (text.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (isRecord(parsed)) {
          const fromJson = readIdField(parsed);
          if (fromJson !== null) {
            return fromJson;
          }
        }
      } catch {
        // Fall through to plain-text matchers.
      }
    }
    const createdMatch = /\bTask\s+#?([A-Za-z0-9._-]+)\s+created\b/i.exec(text);
    if (createdMatch?.[1] !== undefined) {
      return clampStudioId(createdMatch[1]);
    }
    const fieldMatch = /\btask(?:_id|Id)\s*[:=]\s*#?([A-Za-z0-9._-]+)\b/i.exec(text);
    if (fieldMatch?.[1] !== undefined) {
      return clampStudioId(fieldMatch[1]);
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
    const id = clampStudioId(toolInput.taskId, nextProvisionalTaskId(existingSteps));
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
    if (taskId.length === 0 || !existingSteps.some((step) => step.id === taskId)) {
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
  /**
   * Set for a call to a connected app. What the app is asked and answers stays out of the
   * timeline, and each update names the call: an app can name a tool like one of Zeke's.
   */
  readonly appCall: AdapterToolCall | undefined;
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
    readonly call?: AdapterToolCall;
    readonly appCall?: AdapterToolCall | undefined;
  }) => void;
  readonly recordToolProgress: (params: {
    readonly id: unknown;
    readonly kind: StudioActivityKind;
    readonly title: string;
    readonly appCall?: AdapterToolCall | undefined;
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

const isTerminalTaskStatus = (status: string | null): boolean =>
  status === "completed" || status === "failed" || status === "killed" || status === "stopped";

export const createClaudeAttemptStreamTracker = (callbacks: {
  readonly emitTextDelta: (delta: string) => void;
  readonly emitActivity: (item: StudioActivityItem, call?: AdapterToolCall) => void;
}): ClaudeAttemptStreamTracker => {
  const paragraphs = makeParagraphBreakTracker(callbacks.emitTextDelta);

  const activities = new Map<string, TrackedClaudeActivity>();
  const taskIdToActivityId = new Map<string, string>();

  const emitUpdatedActivity = (
    entry: TrackedClaudeActivity,
    nextStatus: "running" | "completed" | "failed",
    nextDetail?: string | null,
  ) => {
    const resolvedDetail =
      nextDetail !== undefined && entry.appCall === undefined ? nextDetail : entry.item.detail;
    const nextItem: StudioActivityItem = {
      id: entry.item.id,
      kind: entry.item.kind,
      title: entry.item.title,
      detail: resolvedDetail,
      status: nextStatus,
      startedAt: entry.item.startedAt,
      finishedAt: nextStatus === "running" ? null : new Date().toISOString(),
    };
    entry.item = nextItem;
    callbacks.emitActivity(nextItem, entry.appCall);
  };

  const registerRunningActivity = (params: {
    readonly id: string;
    readonly kind: StudioActivityKind;
    readonly title: string;
    readonly detail: string | null;
    readonly startedAt?: string;
    readonly backgrounded: boolean;
    readonly call?: AdapterToolCall | undefined;
    readonly appCall?: AdapterToolCall | undefined;
  }) => {
    const item: StudioActivityItem = {
      id: params.id,
      kind: params.kind,
      title: params.title,
      detail: params.detail,
      status: "running",
      startedAt: params.startedAt ?? new Date().toISOString(),
      finishedAt: null,
    };
    activities.set(params.id, {
      item,
      appCall: params.appCall,
      backgrounded: params.backgrounded,
      completedByToolResult: false,
      settledByTaskNotification: false,
    });
    callbacks.emitActivity(item, params.appCall ?? params.call);
  };

  const reopenIfPlaceholderCompleted = (entry: TrackedClaudeActivity) => {
    if (
      entry.backgrounded &&
      entry.completedByToolResult &&
      !entry.settledByTaskNotification &&
      entry.item.status === "completed"
    ) {
      // Handle the race where the placeholder `tool_result` arrived before `task_started`/`task_updated`.
      entry.completedByToolResult = false;
      emitUpdatedActivity(entry, "running");
    }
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
    emitText: paragraphs.emitText,

    markTurnBoundary: paragraphs.markBoundary,

    recordToolUse: ({ id: rawId, kind, title, detail, backgrounded, call, appCall }) => {
      paragraphs.markBoundary();
      const id = normalizeActivityId(rawId);
      const existing = activities.get(id);
      if (existing !== undefined && existing.settledByTaskNotification) {
        return;
      }
      const normalizedDetail =
        detail !== undefined && detail !== null
          ? clampActivityDetail(detail)
          : (existing?.item.detail ?? null);
      registerRunningActivity({
        id,
        kind,
        title,
        detail: normalizedDetail,
        ...(existing !== undefined ? { startedAt: existing.item.startedAt } : {}),
        backgrounded: (existing?.backgrounded ?? false) || backgrounded,
        call,
        appCall,
      });
    },

    recordToolProgress: ({ id: rawId, kind, title, appCall }) => {
      const id = normalizeActivityId(rawId);
      // Coalesce periodic `-heartbeat-<n>` updates onto the parent tool call and never
      // resurrect settled tools or spam duplicate running rows into SQLite `run_events`.
      if (activities.has(id)) {
        return;
      }
      registerRunningActivity({
        id,
        kind,
        title,
        detail: null,
        backgrounded: false,
        appCall,
      });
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
          const existingDetail = entry.item.detail;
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
        reopenIfPlaceholderCompleted(existing);
        return;
      }

      if (ambient) {
        return;
      }
      registerRunningActivity({
        id: activityId,
        kind: "tool",
        title: clampStudioTitle(description, "Background task"),
        detail: null,
        backgrounded: isBackgrounded,
      });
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
      if (candidate === null || candidate === entry.item.detail) {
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
      reopenIfPlaceholderCompleted(entry);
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

export interface ClaudeSdkMessageRouteContext {
  readonly streamTracker: ClaudeAttemptStreamTracker;
  readonly pendingTaskCreates: Map<string, string>;
  readonly getPlanSteps: () => ReadonlyArray<StudioPlanStep>;
  readonly emitPlan: (plan: StudioPlan) => void;
  readonly markOutput: () => void;
  readonly getEmittedDeltaThisTurn: () => boolean;
  readonly setEmittedDeltaThisTurn: (value: boolean) => void;
  /** An app's own name of a tool, when this run's gateway to connected apps offers it. */
  readonly gatewayToolOf?: ((toolName: string) => string | undefined) | undefined;
}

export type ClaudeSdkMessageRouteResult =
  | { readonly kind: "continue" }
  | {
      readonly kind: "result_error";
      readonly errorCode: string;
      readonly errorMessage: string;
    };

/**
 * Routes a single Claude Agent SDK stream message to the attempt's
 * `ClaudeAttemptStreamTracker` / plan emitter, returning `"result_error"`
 * on a non-success `result` frame.
 */
export const routeClaudeSdkMessage = (
  rawMessage: Record<string, unknown>,
  ctx: ClaudeSdkMessageRouteContext,
): ClaudeSdkMessageRouteResult => {
  switch (rawMessage.type) {
    case "stream_event": {
      const event = rawMessage.event;
      if (
        isRecord(event) &&
        event.type === "content_block_delta" &&
        isRecord(event.delta) &&
        event.delta.type === "text_delta" &&
        typeof event.delta.text === "string" &&
        event.delta.text.length > 0
      ) {
        ctx.setEmittedDeltaThisTurn(true);
        ctx.markOutput();
        ctx.streamTracker.emitText(event.delta.text);
      }
      return { kind: "continue" };
    }

    case "assistant": {
      const content = isRecord(rawMessage.message) ? rawMessage.message.content : undefined;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isRecord(block)) {
            continue;
          }
          if (
            block.type === "text" &&
            typeof block.text === "string" &&
            block.text.length > 0 &&
            !ctx.getEmittedDeltaThisTurn()
          ) {
            ctx.markOutput();
            ctx.streamTracker.emitText(block.text);
          } else if (block.type === "tool_use" && typeof block.name === "string") {
            ctx.markOutput();
            const plan = extractClaudePlanFromToolUse(block.name, block.input, ctx.getPlanSteps());
            if (plan !== null) {
              if (
                block.name === "TaskCreate" &&
                typeof block.id === "string" &&
                block.id.length > 0
              ) {
                const createdStep = plan.steps[plan.steps.length - 1];
                if (createdStep !== undefined) {
                  ctx.pendingTaskCreates.set(block.id, createdStep.id);
                }
              }
              ctx.streamTracker.markTurnBoundary();
              ctx.emitPlan(plan);
            } else {
              const targetPath = isRecord(block.input)
                ? (extractClaudeTargetPathField(block.input, block.name)?.value ?? null)
                : null;
              const gatewayTool = ctx.gatewayToolOf?.(block.name);
              const backgrounded =
                gatewayTool === undefined &&
                isRecord(block.input) &&
                block.input.run_in_background === true;
              const described =
                gatewayTool === undefined
                  ? describeClaudeToolActivity(block.name, block.input, targetPath)
                  : { title: appToolTitle(gatewayTool), detail: null };
              ctx.streamTracker.recordToolUse({
                id: block.id,
                kind: claudeActivityKindForTool(block.name),
                title: described.title,
                detail: described.detail,
                backgrounded,
                call: { name: block.name, input: block.input },
                appCall: gatewayTool === undefined ? undefined : { name: block.name },
              });
            }
          }
        }
      }
      return { kind: "continue" };
    }

    case "user": {
      const content = isRecord(rawMessage.message) ? rawMessage.message.content : undefined;
      if (Array.isArray(content)) {
        const toolResults = content.filter(
          (block): block is Record<string, unknown> & { readonly tool_use_id: string } =>
            isRecord(block) &&
            block.type === "tool_result" &&
            typeof block.tool_use_id === "string" &&
            block.tool_use_id.length > 0,
        );
        const messageToolUseResult =
          toolResults.length === 1 ? rawMessage.tool_use_result : undefined;
        for (const block of toolResults) {
          const toolUseId = block.tool_use_id;
          const isError = block.is_error === true;
          ctx.streamTracker.recordToolResult(toolUseId, isError, block.content);

          const provisionalStepId = ctx.pendingTaskCreates.get(toolUseId);
          if (provisionalStepId !== undefined) {
            ctx.pendingTaskCreates.delete(toolUseId);
            const steps = ctx.getPlanSteps();
            if (isError) {
              const pruned = steps.filter((step) => step.id !== provisionalStepId);
              if (pruned.length !== steps.length) {
                ctx.emitPlan({ updatedAt: new Date().toISOString(), steps: pruned });
              }
            } else {
              const realId = extractClaudeTaskCreateResultId(messageToolUseResult, block.content);
              if (
                realId !== null &&
                realId !== provisionalStepId &&
                steps.some((step) => step.id === provisionalStepId) &&
                !steps.some((step) => step.id === realId)
              ) {
                const rebound = steps.map((step) =>
                  step.id === provisionalStepId ? { ...step, id: realId } : step,
                );
                ctx.emitPlan({ updatedAt: new Date().toISOString(), steps: rebound });
              }
            }
          }
        }
      }
      return { kind: "continue" };
    }

    case "system": {
      const subtype = rawMessage.subtype;
      if (subtype === "task_started" && typeof rawMessage.task_id === "string") {
        ctx.streamTracker.recordTaskStarted({
          taskId: rawMessage.task_id,
          toolUseId: typeof rawMessage.tool_use_id === "string" ? rawMessage.tool_use_id : null,
          description: typeof rawMessage.description === "string" ? rawMessage.description : "",
          isBackgrounded: rawMessage.is_backgrounded === true,
          ambient: rawMessage.ambient === true,
        });
      } else if (subtype === "task_progress" && typeof rawMessage.task_id === "string") {
        ctx.streamTracker.recordTaskProgress({
          taskId: rawMessage.task_id,
          toolUseId: typeof rawMessage.tool_use_id === "string" ? rawMessage.tool_use_id : null,
          summary: typeof rawMessage.summary === "string" ? rawMessage.summary : null,
          description: typeof rawMessage.description === "string" ? rawMessage.description : "",
        });
      } else if (
        subtype === "task_updated" &&
        typeof rawMessage.task_id === "string" &&
        isRecord(rawMessage.patch)
      ) {
        ctx.streamTracker.recordTaskUpdated({
          taskId: rawMessage.task_id,
          isBackgrounded: rawMessage.patch.is_backgrounded === true,
          status: typeof rawMessage.patch.status === "string" ? rawMessage.patch.status : null,
        });
      } else if (subtype === "task_notification" && typeof rawMessage.task_id === "string") {
        ctx.streamTracker.recordTaskNotification({
          taskId: rawMessage.task_id,
          toolUseId: typeof rawMessage.tool_use_id === "string" ? rawMessage.tool_use_id : null,
          status: typeof rawMessage.status === "string" ? rawMessage.status : "completed",
        });
      }
      return { kind: "continue" };
    }

    case "tool_progress": {
      ctx.markOutput();
      const toolName =
        typeof rawMessage.tool_name === "string" && rawMessage.tool_name.trim().length > 0
          ? rawMessage.tool_name.trim()
          : "Tool";
      const gatewayTool = ctx.gatewayToolOf?.(toolName);
      ctx.streamTracker.recordToolProgress({
        id: rawMessage.tool_use_id,
        kind: claudeActivityKindForTool(toolName),
        title:
          gatewayTool === undefined
            ? clampStudioTitle(toolName, "Tool")
            : appToolTitle(gatewayTool),
        appCall: gatewayTool === undefined ? undefined : { name: toolName },
      });
      return { kind: "continue" };
    }

    case "result": {
      const subtype = typeof rawMessage.subtype === "string" ? rawMessage.subtype : "error";
      const isError = rawMessage.is_error === true;
      if (subtype === "success" && !isError) {
        // Do not emit RunTerminal yet: Claude Code may keep the stream open for
        // in-flight background tasks (e.g. `Bash` with `run_in_background`) and
        // stream a follow-up reply once they notify. `for await` ends as soon as
        // the SDK's session reaches `idle` and closes the stream.
        ctx.setEmittedDeltaThisTurn(false);
        ctx.streamTracker.markTurnBoundary();
        return { kind: "continue" };
      }
      const errorMessage =
        Array.isArray(rawMessage.errors) && rawMessage.errors.length > 0
          ? String(rawMessage.errors[0])
          : typeof rawMessage.result === "string" && rawMessage.result.trim().length > 0
            ? rawMessage.result.trim()
            : `Claude Code ended with ${subtype}.`;
      return {
        kind: "result_error",
        errorCode: isError && subtype === "success" ? "claude_result_error" : subtype,
        errorMessage,
      };
    }

    default:
      return { kind: "continue" };
  }
};

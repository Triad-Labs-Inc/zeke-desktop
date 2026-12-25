import type {
  RunnerModelInfo,
  StudioActivityItem,
  StudioPermissionMode,
  StudioPlan,
  StudioPlanStep,
  StudioReasoningEffort,
} from "@zeke/shared";
import {
  findOptionValueForLegacyEffort,
  isSafeModelOptionToken,
  isStudioReasoningEffort,
  studioProviderPermissionModes,
  studioReasoningEfforts,
} from "@zeke/shared/studioState";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  doesDirectoryGrantEncloseProtectedRoot,
  evaluateStudioFileWritePolicy,
  filterVerifiedExtraWritableRoots,
  rootsGrantsMustNotEnclose,
  type StudioWriteRoots,
} from "../../studio/fileWritePolicy.ts";
import { isInGitFolder } from "../../studio/gitFolders.ts";
import {
  canonicalizePathWithMissingTail,
  isWithinDirectoryCaseInsensitive,
  resolveExistingDirectory,
} from "../../studio/pathContainment.ts";
import { vendorInstallCommands } from "../../studio/providerSetup.ts";
import type {
  AdapterRunInput,
  AdapterToolCall,
  HarnessAdapterDescriptor,
} from "../HarnessAdapter.ts";
import {
  appendActivityDetailSuffix,
  canonicalizeFsPath,
  clampActivityDetail,
  clampStudioId,
  clampStudioTitle,
  firstSingleLine,
  isRecord,
  maxStudioActivityInlineChars,
  normalizePlanStepStatus,
  raceWithAbort,
  type SpawnedStdioTransport,
  spawnTrackedStdioChild,
} from "./adapterUtils.ts";
import { extractThreadId } from "./codexRouting.ts";
import { canonicalizeConfigDir } from "./credentialLock.ts";
import {
  buildCodexDynamicTools,
  hasStudioTools,
  studioDocumentMcpServerName,
} from "./documentOpsTools.ts";
import { withCodexConfig } from "./codexReadOnly.ts";
import { isJsonRpcTransportFailure, type JsonRpcTransport } from "./jsonRpcTransport.ts";
import { maxEffortWireAliases } from "./modelDiscovery.ts";

/**
 * Pure Codex app-server v2 protocol mappers, permission/sandbox policy builders,
 * directory-grant containment validators, reasoning-effort resolution, and error classifiers.
 */

export type CodexApprovalPolicy =
  | "untrusted"
  | "on-request"
  | "never"
  | {
      readonly granular: {
        readonly sandbox_approval: boolean;
        readonly rules: boolean;
        readonly skill_approval: boolean;
        readonly request_permissions: boolean;
        readonly mcp_elicitations: boolean;
      };
    };

export interface CodexPermissionPolicy {
  readonly approvalPolicy: CodexApprovalPolicy;
  readonly approvalsReviewer: "user";
  readonly sandbox: "read-only" | "workspace-write" | "danger-full-access";
  readonly sandboxPolicy: Record<string, unknown>;
}

const createUniqueStringCollector = () => {
  const seen = new Set<string>();
  const items: Array<string> = [];
  return {
    push: (val: unknown) => {
      if (typeof val !== "string") {
        return;
      }
      const trimmed = val.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        items.push(trimmed);
      }
    },
    values: (): ReadonlyArray<string> => items,
  };
};

const isCanonicalDirEnclosingProtectedRoot = (
  canonicalCandidate: string,
  protectedRoots: ReadonlyArray<string>,
): boolean => {
  for (const rawRoot of protectedRoots) {
    const trimmedRoot = rawRoot.trim();
    if (trimmedRoot.length === 0) {
      continue;
    }
    const canonicalRoot = canonicalizePathWithMissingTail(path.resolve(trimmedRoot));
    if (
      canonicalRoot === null ||
      isWithinDirectoryCaseInsensitive(canonicalCandidate, canonicalRoot)
    ) {
      return true;
    }
  }
  return false;
};

const hasProtectedRootInsideDir = (
  dirPath: string | undefined,
  protectedRoots: ReadonlyArray<string>,
): boolean => {
  if (dirPath === undefined || dirPath.trim().length === 0 || protectedRoots.length === 0) {
    return false;
  }
  const canonicalDir = canonicalizePathWithMissingTail(path.resolve(dirPath.trim()));
  if (canonicalDir === null) {
    return true;
  }
  return isCanonicalDirEnclosingProtectedRoot(canonicalDir, protectedRoots);
};

/**
 * The extra folders Codex's OS sandbox may write beside `workDir`: each one
 * canonical, outside every protected root, not holding one, and not holding
 * or equal to a read-only root. Anything else is dropped, never widened.
 */
export const verifiedCodexExtraWritableRoots = (
  canonicalWork: string,
  roots: Pick<StudioWriteRoots, "extraWritableRoots" | "readOnlyRoots">,
  protectedRoots: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  filterVerifiedExtraWritableRoots(canonicalWork, {
    protectedRoots,
    readOnlyRoots: roots.readOnlyRoots ?? null,
    extraWritableRoots: roots.extraWritableRoots ?? null,
  }).filter((canonical) => !isCanonicalDirEnclosingProtectedRoot(canonical, protectedRoots));

/**
 * What a command may write beside `workDir` in "Auto", where Codex asks about none. Of a
 * shared Git folder that is only where Git keeps commits and branches, so its settings and
 * hooks still take the person's say. Codex itself guards the `.git` right in a writable root,
 * and a worktree's own folder in the shared one, so a commit from a worktree asks either way.
 */
const withoutGitSettings = (extraRoot: string): ReadonlyArray<string> =>
  isInGitFolder(extraRoot, extraRoot)
    ? ["objects", "refs", "logs"]
        .map((name) => path.join(extraRoot, name))
        // Not one that is missing or a link: a command could make it a link to the hooks.
        .filter((folder) => resolveExistingDirectory(folder) === folder)
    : [extraRoot];

/**
 * Fail-closed mapping from Zeke permission tiers to Codex v2 `AskForApproval`
 * and `SandboxPolicy`.
 *
 * Security invariants:
 * - Never broadens access beyond what the user chose.
 * - `full_access` maps to `danger-full-access` when no `readOnlyRoots` require
 *   an OS sandbox boundary: when `protectedRoots` are active, it pairs
 *   `danger-full-access` with `approvalPolicy: "untrusted"` +
 *   `approvalsReviewer: "user"` so every mutating command and file change passes
 *   through Studio's pre-execution gate (`codexRouting.ts`), which auto-accepts
 *   safe commands/writes in `full_access` while hard-declining `protectedRoots`.
 *   When `readOnlyRoots` are active, `full_access` keeps `workspace-write` (or
 *   `read-only` if nested inside `workDir`) with `sandbox_approval: true` and
 *   `request_permissions: true` so Codex can ask the user to escalate instead of
 *   failing silently.
 * - Excludes `$TMPDIR` or `/tmp` from `workspaceWrite` whenever any guarded root
 *   resides inside them.
 */
export const mapCodexPermissionPolicy = (
  mode: StudioPermissionMode,
  workDir: string,
  protectedRoots: ReadonlyArray<string> = [],
  roots: Pick<StudioWriteRoots, "extraWritableRoots" | "readOnlyRoots"> = {},
): CodexPermissionPolicy => {
  const canonicalWork = canonicalizeFsPath(workDir);
  const extraRoots = verifiedCodexExtraWritableRoots(canonicalWork, roots, protectedRoots);
  const writableRoots = [canonicalWork, ...extraRoots];
  const guardedRoots = [...protectedRoots, ...(roots.readOnlyRoots ?? [])];
  const hasProtectedRoots = protectedRoots.some((root) => root.trim().length > 0);
  const hasReadOnlyRoots = (roots.readOnlyRoots ?? []).some((root) => root.trim().length > 0);
  // Codex's `workspaceWrite` sandbox grants an entire root without a nested `denyWrite`
  // carve-out. If a read-only or protected root sits strictly inside any writable root
  // (or cannot be canonicalized), fail closed to `read-only` + `untrusted` so shell
  // commands never bypass it.
  const hasNestedGuardedRoot = guardedRoots.some((rawRoot) => {
    const trimmed = rawRoot.trim();
    if (trimmed.length === 0) {
      return false;
    }
    const canonicalGuarded = canonicalizePathWithMissingTail(path.resolve(trimmed));
    if (canonicalGuarded === null) {
      return true;
    }
    return writableRoots.some(
      (writable) =>
        isWithinDirectoryCaseInsensitive(writable, canonicalGuarded) &&
        !isWithinDirectoryCaseInsensitive(canonicalGuarded, writable),
    );
  });
  const excludeTmpdirEnvVar =
    hasProtectedRootInsideDir(process.env.TMPDIR, guardedRoots) ||
    hasProtectedRootInsideDir(tmpdir(), guardedRoots);
  const excludeSlashTmp = hasProtectedRootInsideDir("/tmp", guardedRoots);

  if (hasNestedGuardedRoot) {
    return {
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandbox: "read-only",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    };
  }

  switch (mode) {
    case "supervised":
      return {
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandbox: "read-only",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
      };
    case "allow_edits":
      // Use `untrusted` + `approvalsReviewer: "user"` so Codex routes approval prompts
      // to Studio (never `auto_review`) while `handleFileChangeApproval` auto-approves
      // verified writes inside `workDir` (and outside `protectedRoots`).
      return {
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandbox: "workspace-write",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots,
          networkAccess: false,
          excludeTmpdirEnvVar,
          excludeSlashTmp,
        },
      };
    case "auto":
      // Codex's own "Auto" preset: commands run without asking inside the
      // `workspace-write` OS sandbox, and only requests to leave it (escalation,
      // network, writes outside `workDir`) come back for approval. The reviewer
      // stays `user`, never `auto_review`, so those requests still pass Studio's
      // protected-folder checks instead of Codex's reviewer subagent.
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandbox: "workspace-write",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [canonicalWork, ...extraRoots.flatMap(withoutGitSettings)],
          networkAccess: false,
          excludeTmpdirEnvVar,
          excludeSlashTmp,
        },
      };
    case "full_access": {
      if (hasReadOnlyRoots) {
        return {
          approvalPolicy: {
            granular: {
              sandbox_approval: true,
              rules: false,
              skill_approval: false,
              request_permissions: true,
              mcp_elicitations: true,
            },
          },
          approvalsReviewer: "user",
          sandbox: "workspace-write",
          sandboxPolicy: {
            type: "workspaceWrite",
            writableRoots,
            networkAccess: true,
            excludeTmpdirEnvVar,
            excludeSlashTmp,
          },
        };
      }
      if (hasProtectedRoots) {
        // Keep `danger-full-access` so real-world workflows run unsandboxed, while
        // routing mutating commands and file writes through Studio's pre-execution
        // approval handler (`codexRouting.ts`), which auto-accepts safe operations
        // in `full_access` and hard-declines `protectedRoots`.
        return {
          approvalPolicy: "untrusted",
          approvalsReviewer: "user",
          sandbox: "danger-full-access",
          sandboxPolicy: { type: "dangerFullAccess" },
        };
      }
      return {
        approvalPolicy: {
          granular: {
            sandbox_approval: false,
            rules: false,
            skill_approval: false,
            request_permissions: false,
            mcp_elicitations: true,
          },
        },
        approvalsReviewer: "user",
        sandbox: "danger-full-access",
        sandboxPolicy: { type: "dangerFullAccess" },
      };
    }
    default: {
      const exhaustive: never = mode;
      return exhaustive;
    }
  }
};

export interface CodexOptionNote {
  readonly title: string;
  readonly detail: string;
}

export interface CodexResolvedEffort {
  readonly wireEffort: string | undefined;
  readonly effectiveEffort: StudioReasoningEffort | undefined;
  readonly note: CodexOptionNote | null;
}

export interface CodexResolvedTurnOptions {
  readonly wireEffort: string | undefined;
  readonly hasServiceTierOverride: boolean;
  readonly serviceTier: string | null | undefined;
  readonly notes: ReadonlyArray<CodexOptionNote>;
}

const knownCodexEffortWireValues: ReadonlySet<string> = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "extra_high",
  "extra-high",
  "max",
  "ultra",
]);

const codexEffortRank = (value: string): number | null => {
  switch (value.trim().toLowerCase()) {
    case "none":
      return 0;
    case "minimal":
      return 1;
    case "low":
      return 2;
    case "medium":
      return 3;
    case "high":
      return 4;
    case "xhigh":
    case "extra_high":
    case "extra-high":
      return 5;
    case "max":
      return 6;
    case "ultra":
      return 7;
    case "persistent":
      return 8;
    default:
      return null;
  }
};

const clampWireEffortToSupported = (
  requested: string,
  supportedWire: ReadonlyArray<string>,
): string | undefined => {
  if (supportedWire.length === 0) {
    return undefined;
  }
  const reqRank = codexEffortRank(requested);
  if (reqRank === null) {
    return undefined;
  }
  let bestLower: { readonly id: string; readonly rank: number } | null = null;
  let lowest: { readonly id: string; readonly rank: number } | null = null;
  for (const candidate of supportedWire) {
    const rank = codexEffortRank(candidate);
    if (rank === null) {
      continue;
    }
    if (rank <= reqRank && (bestLower === null || rank > bestLower.rank)) {
      bestLower = { id: candidate, rank };
    }
    if (lowest === null || rank < lowest.rank) {
      lowest = { id: candidate, rank };
    }
  }
  return bestLower?.id ?? lowest?.id;
};

const pickWireEffortString = (
  effort: StudioReasoningEffort,
  rawWireEfforts: ReadonlyArray<string> | undefined,
): string | undefined => {
  if (rawWireEfforts !== undefined && rawWireEfforts.length > 0) {
    const exact = rawWireEfforts.find((candidate) => candidate.toLowerCase() === effort);
    if (exact !== undefined) {
      return exact;
    }
    if (effort === "max") {
      for (const alias of maxEffortWireAliases) {
        const matched = rawWireEfforts.find((candidate) => candidate.toLowerCase() === alias);
        if (matched !== undefined) {
          return matched;
        }
      }
    }
    return clampWireEffortToSupported(effort, rawWireEfforts);
  }
  // Traditional Codex app-server wire alias when raw catalog metadata wasn't captured.
  return effort === "max" ? "xhigh" : effort;
};

const clampToSupportedEffort = (
  requested: StudioReasoningEffort,
  supported: ReadonlyArray<StudioReasoningEffort>,
): StudioReasoningEffort | undefined => {
  if (supported.length === 0) {
    return undefined;
  }
  const ordered = studioReasoningEfforts.filter((level) => supported.includes(level));
  if (ordered.length === 0) {
    return undefined;
  }
  const requestedIndex = studioReasoningEfforts.indexOf(requested);
  let bestLower: StudioReasoningEffort | undefined;
  for (const level of ordered) {
    if (studioReasoningEfforts.indexOf(level) <= requestedIndex) {
      bestLower = level;
    }
  }
  return bestLower ?? ordered[0];
};

/**
 * Resolves a requested Studio reasoning effort against the model's advertised
 * capabilities, reverse-mapping wire aliases (`"max"` <-> `"xhigh"`) and
 * visibly clamping or omitting unsupported efforts instead of silently failing.
 */
export const resolveCodexTurnEffort = (options: {
  readonly modelId: string;
  readonly requestedEffort: StudioReasoningEffort | undefined;
  readonly modelInfos?: ReadonlyArray<RunnerModelInfo> | undefined;
  readonly rawWireEffortsByModel?: ReadonlyMap<string, ReadonlyArray<string>> | undefined;
}): CodexResolvedEffort => {
  const { modelId, requestedEffort, modelInfos, rawWireEffortsByModel } = options;
  if (requestedEffort === undefined || !isStudioReasoningEffort(requestedEffort)) {
    return { wireEffort: undefined, effectiveEffort: undefined, note: null };
  }

  const modelInfo = modelInfos?.find((entry) => entry.id === modelId);
  const rawWireEfforts =
    rawWireEffortsByModel?.get(modelId) ??
    modelInfo?.options?.find((opt) => opt.id === "reasoning_effort")?.values.map((v) => v.id);

  if (
    modelInfo?.supportsEffort === false ||
    (modelInfo?.supportedEfforts !== undefined && modelInfo.supportedEfforts.length === 0)
  ) {
    return {
      wireEffort: undefined,
      effectiveEffort: undefined,
      note: {
        title: "Reasoning effort not supported",
        detail: `${modelId} does not support reasoning effort; using the model default instead of "${requestedEffort}".`,
      },
    };
  }

  if (
    modelInfo?.supportedEfforts !== undefined &&
    !modelInfo.supportedEfforts.includes(requestedEffort)
  ) {
    const clamped = clampToSupportedEffort(requestedEffort, modelInfo.supportedEfforts);
    if (clamped === undefined) {
      return {
        wireEffort: undefined,
        effectiveEffort: undefined,
        note: {
          title: "Reasoning effort not supported",
          detail: `${modelId} does not support "${requestedEffort}" reasoning effort; using the model default.`,
        },
      };
    }
    return {
      wireEffort: pickWireEffortString(clamped, rawWireEfforts),
      effectiveEffort: clamped,
      note: {
        title: `Reasoning effort adjusted to ${clamped}`,
        detail: `${modelId} does not support "${requestedEffort}" reasoning effort; using "${clamped}" instead.`,
      },
    };
  }

  return {
    wireEffort: pickWireEffortString(requestedEffort, rawWireEfforts),
    effectiveEffort: requestedEffort,
    note: null,
  };
};

/**
 * Resolves a Codex turn's `effort` and `serviceTier` from native
 * `RunTarget.options.extra` (validated against the model's advertised options),
 * falling back seamlessly to legacy `RunTarget.options.reasoningEffort`.
 */
export const resolveCodexTurnOptions = (options: {
  readonly modelId: string;
  readonly requestedEffort: StudioReasoningEffort | undefined;
  readonly requestedExtra?: Readonly<Record<string, unknown>> | undefined;
  readonly modelInfos?: ReadonlyArray<RunnerModelInfo> | undefined;
  readonly rawWireEffortsByModel?: ReadonlyMap<string, ReadonlyArray<string>> | undefined;
  readonly fastServiceTierWireByModel?: ReadonlyMap<string, string> | undefined;
}): CodexResolvedTurnOptions => {
  const {
    modelId,
    requestedEffort,
    requestedExtra,
    modelInfos,
    rawWireEffortsByModel,
    fastServiceTierWireByModel,
  } = options;
  const modelInfo = modelInfos?.find((entry) => entry.id === modelId);
  const effortOption = modelInfo?.options?.find((opt) => opt.id === "reasoning_effort");
  const advertisedWireEfforts =
    rawWireEffortsByModel?.get(modelId) ?? effortOption?.values.map((v) => v.id);
  const notes: Array<CodexOptionNote> = [];

  let wireEffort: string | undefined;
  const rawNativeEffort =
    typeof requestedExtra?.reasoning_effort === "string"
      ? requestedExtra.reasoning_effort.trim()
      : typeof requestedExtra?.reasoningEffort === "string"
        ? requestedExtra.reasoningEffort.trim()
        : undefined;

  if (rawNativeEffort !== undefined && rawNativeEffort.length > 0) {
    if (
      modelInfo?.supportsEffort === false &&
      (advertisedWireEfforts === undefined || advertisedWireEfforts.length === 0)
    ) {
      notes.push({
        title: "Reasoning effort not supported",
        detail: `${modelId} does not support reasoning effort; using the model default instead of "${rawNativeEffort}".`,
      });
    } else if (advertisedWireEfforts !== undefined && advertisedWireEfforts.length > 0) {
      const exact = advertisedWireEfforts.find(
        (candidate) => candidate.toLowerCase() === rawNativeEffort.toLowerCase(),
      );
      if (exact !== undefined) {
        wireEffort = exact;
      } else {
        const lowerNative = rawNativeEffort.toLowerCase();
        const clamped =
          clampWireEffortToSupported(rawNativeEffort, advertisedWireEfforts) ??
          (isStudioReasoningEffort(lowerNative) && effortOption !== undefined
            ? findOptionValueForLegacyEffort(effortOption, lowerNative)
            : undefined);
        if (clamped !== undefined) {
          wireEffort = clamped;
          notes.push({
            title: `Reasoning effort adjusted to ${clamped}`,
            detail: `${modelId} does not support "${rawNativeEffort}" reasoning effort; using "${clamped}" instead.`,
          });
        } else {
          notes.push({
            title: "Reasoning effort not supported",
            detail: `${modelId} does not support "${rawNativeEffort}" reasoning effort; using the model default.`,
          });
        }
      }
    } else if (
      isSafeModelOptionToken(rawNativeEffort) &&
      knownCodexEffortWireValues.has(rawNativeEffort.toLowerCase())
    ) {
      wireEffort = rawNativeEffort.toLowerCase();
    }
  } else {
    const legacy = resolveCodexTurnEffort({
      modelId,
      requestedEffort,
      modelInfos,
      rawWireEffortsByModel,
    });
    wireEffort = legacy.wireEffort;
    if (legacy.note !== null) {
      notes.push(legacy.note);
    }
  }

  let hasServiceTierOverride = false;
  let serviceTier: string | null | undefined;
  const rawTier =
    typeof requestedExtra?.service_tier === "string"
      ? requestedExtra.service_tier.trim().toLowerCase()
      : undefined;
  const serviceTierOption = modelInfo?.options?.find((opt) => opt.id === "service_tier");
  const fastWireTier = fastServiceTierWireByModel?.get(modelId);
  const supportsFastTier =
    fastWireTier !== undefined || (serviceTierOption?.values.some((v) => v.id === "fast") ?? false);

  if (rawTier === "fast") {
    if (supportsFastTier) {
      hasServiceTierOverride = true;
      // Prefer the live catalog's exact fast tier id (`"priority"` on Codex 0.180+,
      // `"fast"` on older builds), falling back to `"fast"` which both accept.
      serviceTier = fastWireTier ?? "fast";
    } else {
      notes.push({
        title: "Fast mode not supported",
        detail: `${modelId} does not support fast mode; using standard speed.`,
      });
    }
  } else if (rawTier === "standard" && supportsFastTier) {
    // Explicitly send `null` so a resumed thread previously using fast mode resets to standard.
    hasServiceTierOverride = true;
    serviceTier = null;
  }

  return { wireEffort, hasServiceTierOverride, serviceTier, notes };
};

export const mapCodexPlan = (params: Record<string, unknown>): StudioPlan | null => {
  if (!Array.isArray(params.plan)) {
    return null;
  }
  const steps: Array<StudioPlanStep> = [];
  for (let i = 0; i < params.plan.length; i += 1) {
    const raw: unknown = params.plan[i];
    if (!isRecord(raw) || typeof raw.step !== "string" || raw.step.trim().length === 0) {
      continue;
    }
    steps.push({
      id: `codex-step-${i + 1}`,
      label: clampStudioTitle(raw.step, `Step ${i + 1}`),
      status: normalizePlanStepStatus(raw.status),
    });
  }
  return steps.length > 0 ? { updatedAt: new Date().toISOString(), steps } : null;
};

export const readCodexCommandText = (rawCommand: unknown): string => {
  if (typeof rawCommand === "string") {
    return rawCommand.trim();
  }
  if (Array.isArray(rawCommand)) {
    return rawCommand
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .join(" ")
      .trim();
  }
  return "";
};

export const extractCodexFileChangePaths = (
  params: Record<string, unknown>,
): ReadonlyArray<string> => {
  const collector = createUniqueStringCollector();
  collector.push(params.grantRoot);
  collector.push(params.path);
  if (Array.isArray(params.paths)) {
    for (const entry of params.paths) {
      collector.push(entry);
    }
  }
  const inspectChangeCollection = (collection: unknown) => {
    if (Array.isArray(collection)) {
      for (const item of collection) {
        if (isRecord(item)) {
          collector.push(item.path);
          collector.push(item.filePath);
          collector.push(item.file_path);
          collector.push(item.move_path);
          collector.push(item.movePath);
          if (isRecord(item.kind)) {
            collector.push(item.kind.move_path);
            collector.push(item.kind.movePath);
          }
        }
      }
    } else if (isRecord(collection)) {
      for (const [key, val] of Object.entries(collection)) {
        collector.push(key);
        if (isRecord(val)) {
          collector.push(val.move_path);
          collector.push(val.movePath);
        }
      }
    }
  };
  inspectChangeCollection(params.changes);
  inspectChangeCollection(params.fileChanges);
  return collector.values();
};

export interface ValidatedCodexFileSystemPermissions {
  readonly ok: true;
  readonly sanitizedFileSystem: Record<string, unknown>;
  readonly writePaths: ReadonlyArray<string>;
}

export interface RejectedCodexFileSystemPermissions {
  readonly ok: false;
  readonly reason: string;
}

const allowedFileSystemPermissionKeys: ReadonlySet<string> = new Set(["read", "write", "entries"]);
const allowedFileSystemEntryKeys: ReadonlySet<string> = new Set(["path", "access"]);

const validateDirectoryWriteCandidate = (
  rawPath: string,
  options: {
    readonly workDir: string;
    readonly mode: StudioPermissionMode;
    readonly protectedRoots: ReadonlyArray<string>;
    readonly readOnlyRoots?: ReadonlyArray<string>;
    readonly extraWritableRoots?: ReadonlyArray<string>;
  },
):
  | { readonly ok: true; readonly canonicalTarget: string }
  | { readonly ok: false; readonly reason: string } => {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "empty_path" };
  }
  const policy = evaluateStudioFileWritePolicy({
    workDir: options.workDir,
    targetPath: trimmed,
    mode: options.mode,
    protectedRoots: options.protectedRoots,
    readOnlyRoots: options.readOnlyRoots ?? null,
    extraWritableRoots: options.extraWritableRoots ?? null,
    allowCreateInSupervised: false,
    canEnforceNewFileOnly: false,
  });
  if (policy.decision === "deny") {
    return { ok: false, reason: policy.reason };
  }
  if (
    doesDirectoryGrantEncloseProtectedRoot(
      policy.canonicalTarget,
      options.workDir,
      rootsGrantsMustNotEnclose(options),
    )
  ) {
    return { ok: false, reason: "encloses_protected_root" };
  }
  return { ok: true, canonicalTarget: policy.canonicalTarget };
};

/**
 * Strictly validates and reconstructs Codex `permissions.fileSystem` payloads
 * (never echoing untrusted keys or shapes back verbatim) and rejects any write
 * path that targets OR encloses a protected Studio root.
 */
export const validateCodexFileSystemPermissions = (
  rawFileSystem: unknown,
  options: {
    readonly workDir: string;
    readonly mode: StudioPermissionMode;
    readonly protectedRoots: ReadonlyArray<string>;
    readonly readOnlyRoots?: ReadonlyArray<string>;
    readonly extraWritableRoots?: ReadonlyArray<string>;
  },
): ValidatedCodexFileSystemPermissions | RejectedCodexFileSystemPermissions => {
  if (!isRecord(rawFileSystem)) {
    return { ok: false, reason: "invalid_filesystem_permissions" };
  }
  for (const key of Object.keys(rawFileSystem)) {
    if (!allowedFileSystemPermissionKeys.has(key)) {
      return { ok: false, reason: `unsupported_filesystem_key:${key}` };
    }
  }

  const sanitized: Record<string, unknown> = {};
  const writePaths = createUniqueStringCollector();

  if (rawFileSystem.read !== undefined && rawFileSystem.read !== null) {
    if (!Array.isArray(rawFileSystem.read)) {
      return { ok: false, reason: "invalid_read_list" };
    }
    const readPaths: Array<string> = [];
    for (const item of rawFileSystem.read) {
      if (typeof item !== "string" || item.trim().length === 0) {
        return { ok: false, reason: "invalid_read_entry" };
      }
      const checked = validateDirectoryWriteCandidate(item, options);
      if (!checked.ok) {
        return checked;
      }
      readPaths.push(checked.canonicalTarget);
    }
    sanitized.read = readPaths;
  }

  if (rawFileSystem.write !== undefined && rawFileSystem.write !== null) {
    if (!Array.isArray(rawFileSystem.write)) {
      return { ok: false, reason: "invalid_write_list" };
    }
    const sanitizedWrite: Array<string> = [];
    for (const item of rawFileSystem.write) {
      if (typeof item !== "string") {
        return { ok: false, reason: "invalid_write_entry" };
      }
      const checked = validateDirectoryWriteCandidate(item, options);
      if (!checked.ok) {
        return checked;
      }
      sanitizedWrite.push(checked.canonicalTarget);
      writePaths.push(checked.canonicalTarget);
    }
    sanitized.write = sanitizedWrite;
  }

  if (rawFileSystem.entries !== undefined && rawFileSystem.entries !== null) {
    if (!Array.isArray(rawFileSystem.entries)) {
      return { ok: false, reason: "invalid_entries_list" };
    }
    const sanitizedEntries: Array<{ readonly path: string; readonly access: string }> = [];
    for (const entry of rawFileSystem.entries) {
      if (!isRecord(entry)) {
        return { ok: false, reason: "invalid_entry_shape" };
      }
      for (const key of Object.keys(entry)) {
        if (!allowedFileSystemEntryKeys.has(key)) {
          return { ok: false, reason: `unsupported_entry_key:${key}` };
        }
      }
      if (typeof entry.path !== "string" || typeof entry.access !== "string") {
        return { ok: false, reason: "invalid_entry_fields" };
      }
      const trimmedPath = entry.path.trim();
      const access = entry.access.trim();
      if (trimmedPath.length === 0 || access.length === 0) {
        return { ok: false, reason: "empty_entry_fields" };
      }
      const normalizedAccess = access.toLowerCase();
      if (normalizedAccess !== "none") {
        const checked = validateDirectoryWriteCandidate(trimmedPath, options);
        if (!checked.ok) {
          return checked;
        }
        sanitizedEntries.push({ path: checked.canonicalTarget, access });
        if (normalizedAccess !== "read") {
          writePaths.push(checked.canonicalTarget);
        }
      } else {
        sanitizedEntries.push({ path: trimmedPath, access });
      }
    }
    sanitized.entries = sanitizedEntries;
  }

  return {
    ok: true,
    sanitizedFileSystem: sanitized,
    writePaths: writePaths.values(),
  };
};

const allowedNetworkPermissionKeys: ReadonlySet<string> = new Set(["enabled"]);
const allowedAdditionalPermissionKeys: ReadonlySet<string> = new Set(["fileSystem", "network"]);

export type ValidatedCodexNetworkPermissions =
  | { readonly ok: true; readonly sanitizedNetwork: Record<string, unknown> }
  | { readonly ok: false; readonly reason: string };

/**
 * Strictly validates and reconstructs Codex `permissions.network` payloads
 * (only `{ enabled?: boolean | null }`) so untrusted fields are never echoed verbatim.
 */
export const validateCodexNetworkPermissions = (
  rawNetwork: unknown,
): ValidatedCodexNetworkPermissions => {
  if (!isRecord(rawNetwork)) {
    return { ok: false, reason: "invalid_network_permissions" };
  }
  for (const key of Object.keys(rawNetwork)) {
    if (!allowedNetworkPermissionKeys.has(key)) {
      return { ok: false, reason: `unsupported_network_key:${key}` };
    }
  }
  const sanitized: Record<string, unknown> = {};
  if (rawNetwork.enabled !== undefined && rawNetwork.enabled !== null) {
    if (typeof rawNetwork.enabled !== "boolean") {
      return { ok: false, reason: "invalid_network_enabled" };
    }
    sanitized.enabled = rawNetwork.enabled;
  }
  return { ok: true, sanitizedNetwork: sanitized };
};

/**
 * Validates `additionalPermissions` attached to `item/commandExecution/requestApproval`
 * before prompting the user so commands cannot smuggle unknown permission keys or
 * request write grants over or enclosing protected Studio folders.
 */
export const validateCodexAdditionalPermissions = (
  additionalPermissions: unknown,
  options: {
    readonly workDir: string;
    readonly mode: StudioPermissionMode;
    readonly protectedRoots: ReadonlyArray<string>;
    readonly readOnlyRoots?: ReadonlyArray<string>;
    readonly extraWritableRoots?: ReadonlyArray<string>;
  },
): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
  if (additionalPermissions === undefined || additionalPermissions === null) {
    return { ok: true };
  }
  if (!isRecord(additionalPermissions)) {
    return { ok: false, reason: "invalid_additional_permissions" };
  }
  for (const key of Object.keys(additionalPermissions)) {
    if (!allowedAdditionalPermissionKeys.has(key)) {
      return { ok: false, reason: `unsupported_additional_permission_key:${key}` };
    }
  }
  if (additionalPermissions.fileSystem !== undefined && additionalPermissions.fileSystem !== null) {
    const validated = validateCodexFileSystemPermissions(additionalPermissions.fileSystem, options);
    if (!validated.ok) {
      return validated;
    }
  }
  if (additionalPermissions.network !== undefined && additionalPermissions.network !== null) {
    const validated = validateCodexNetworkPermissions(additionalPermissions.network);
    if (!validated.ok) {
      return validated;
    }
  }
  return { ok: true };
};

export const mapCodexItemActivity = (
  item: Record<string, unknown>,
  status: "running" | "completed" | "failed",
): StudioActivityItem | null => {
  const itemType = typeof item.type === "string" ? item.type.trim() : "";
  if (itemType === "agentMessage" || itemType === "userMessage" || itemType.length === 0) {
    return null;
  }
  const id = clampStudioId(item.id);
  const kind: StudioActivityItem["kind"] =
    itemType === "commandExecution"
      ? "command"
      : itemType === "fileChange"
        ? "file"
        : itemType === "webSearch"
          ? "web"
          : itemType === "reasoning"
            ? "thinking"
            : "tool";

  let rawTitle = itemType === "reasoning" ? "Thinking" : itemType;
  let detail: string | null = null;
  if (itemType === "commandExecution") {
    const command = readCodexCommandText(item.command);
    if (command.length > 0) {
      rawTitle = firstSingleLine(command);
      if (command.includes("\n") || command.length > maxStudioActivityInlineChars) {
        detail = clampActivityDetail(command);
      }
    } else {
      rawTitle = "Run command";
    }
    if (status === "completed" && typeof item.exitCode === "number" && item.exitCode !== 0) {
      detail = appendActivityDetailSuffix(detail, `Exit code ${item.exitCode}`);
    }
  } else if (itemType === "fileChange") {
    const paths = extractCodexFileChangePaths(item);
    if (paths.length === 1) {
      rawTitle = `Update ${paths[0]}`;
    } else if (paths.length > 1) {
      rawTitle = `Update ${paths.length} files`;
      detail = clampActivityDetail(paths.join(", "));
    } else {
      rawTitle = "Updating files";
    }
  } else if (itemType === "webSearch") {
    const query = typeof item.query === "string" ? item.query.trim() : "";
    rawTitle = query.length > 0 ? `WebSearch · ${firstSingleLine(query)}` : "Searching the web";
  }

  const itemStatus = typeof item.status === "string" ? item.status.trim().toLowerCase() : "";
  const isItemFailure =
    itemStatus === "failed" ||
    itemStatus === "declined" ||
    (itemType === "commandExecution" && typeof item.exitCode === "number" && item.exitCode !== 0);
  if (status === "completed" && itemStatus === "declined") {
    detail = appendActivityDetailSuffix(detail, "Declined");
  }
  const resolvedStatus: StudioActivityItem["status"] =
    status === "completed" && isItemFailure ? "failed" : status;
  const now = new Date().toISOString();
  return {
    id,
    kind,
    title: clampStudioTitle(rawTitle, itemType),
    detail,
    status: resolvedStatus,
    startedAt: now,
    finishedAt: resolvedStatus !== "running" ? now : null,
  };
};

/** The call a step stands for, when it is one to a tool Studio gave this thread, either way it does. */
export const codexToolCallOf = (item: Record<string, unknown>): AdapterToolCall | undefined =>
  typeof item.tool === "string" &&
  (item.type === "dynamicToolCall" ||
    (item.type === "mcpToolCall" && item.server === studioDocumentMcpServerName))
    ? { name: item.tool, input: item.arguments }
    : undefined;

const authErrorPattern =
  /unauthorized|not logged in|login required|authentication[_\s-]?failed|auth(?:entication)?\s+(?:expired|invalid|required)|token\s+expired|signed\s*out|re-?authenticate|invalid\s+api\s+key|\b401\b/i;

const nonRetryableResumePattern =
  /rate[_\s-]?limit|usage[_\s-]?limit|quota|spend[_\s-]?limit|budget[_\s-]?exceeded|billing|server[_\s-]?overloaded|model[_\s-]?not[_\s-]?found|account[_\s-]?on[_\s-]?hold|\b429\b/i;

export const isCodexAuthError = (codexErrorInfo: unknown, message: string): boolean => {
  if (codexErrorInfo === "unauthorized") {
    return true;
  }
  if (
    isRecord(codexErrorInfo) &&
    Object.values(codexErrorInfo).some((entry) => isRecord(entry) && entry.httpStatusCode === 401)
  ) {
    return true;
  }
  return authErrorPattern.test(message);
};

export const isCodexNonRetryableResumeError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return isCodexAuthError(undefined, message) || nonRetryableResumePattern.test(message);
};

export const codexDescriptor: HarnessAdapterDescriptor = {
  provider: "codex",
  driverKind: "codex",
  defaultProviderInstanceId: "codex:default",
  displayName: "Codex",
  supportsResume: true,
  supportsReasoningEffort: true,
  canEnforceNewFileOnly: false,
  supportsAllowOnce: true,
  supportsModelDiscovery: true,
  installHint: vendorInstallCommands.codex,
  authHint: "codex login",
  supportedPermissionModes: studioProviderPermissionModes.codex,
};

export const defaultSpawnCodexServer = (options: {
  readonly runId: string;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly codexHome: string | null;
  readonly processHost: AdapterRunInput["processHost"];
}): Promise<SpawnedStdioTransport> =>
  spawnTrackedStdioChild({
    provider: "codex",
    configDirEnvKey: "CODEX_HOME",
    runId: options.runId,
    binaryPath: options.binaryPath,
    args: ["app-server", "--stdio"],
    cwd: options.cwd,
    configDir: options.codexHome,
    processHost: options.processHost,
    sharedDaemon: true,
    killGraceMillis: 1_000,
  });

export const codexServerKeyOf = (
  binaryPath: string,
  codexHome: string | null,
  credentialGeneration: number,
): string =>
  `${canonicalizeFsPath(binaryPath)}::${canonicalizeConfigDir(codexHome)}::${credentialGeneration}`;

export const buildCodexThreadParams = (
  input: AdapterRunInput,
  policy: CodexPermissionPolicy,
  extras?: Readonly<Record<string, unknown>>,
): Record<string, unknown> => ({
  model: input.target.model,
  cwd: input.workDir,
  approvalPolicy: policy.approvalPolicy,
  approvalsReviewer: policy.approvalsReviewer,
  sandbox: policy.sandbox,
  ...extras,
});

/**
 * Codex asks before most MCP tools, in every permission mode, and Studio declines
 * what it asks that way (`codexRouting.ts`). Main has its own rules for each of
 * these, so `approve` says not to ask, rather than annotations that would call
 * every tool harmless. Codex reads it since 0.122 and ignores it before.
 */
export const buildCodexMcpServerConfig = (
  serverName: string,
  url: string,
  token: string,
): Readonly<Record<string, unknown>> => ({
  mcp_servers: {
    [serverName]: {
      url,
      http_headers: { Authorization: `Bearer ${token}` },
      default_tools_approval_mode: "approve",
    },
  },
});

export const openOrResumeCodexThread = async (params: {
  readonly transport: JsonRpcTransport;
  readonly input: AdapterRunInput;
  readonly policy: CodexPermissionPolicy;
  readonly abortSignal: AbortSignal;
  readonly rpcTimeoutMillis: number;
  readonly resumeConfig?: Readonly<Record<string, unknown>>;
  /** What this thread's Codex config must say however the thread opens. */
  readonly threadConfig?: Readonly<Record<string, unknown>>;
  /**
   * Codex has the thread loaded with another config, and would ignore a new one when it
   * resumes. A fork has the same history and tools and takes one, without stopping the
   * server under other threads. (`thread/unsubscribe` leaves the thread loaded.)
   */
  readonly reopen?: boolean;
}): Promise<{ readonly threadId: string; readonly fellBackToFreshSession: boolean } | null> => {
  const { transport, input, policy, abortSignal, rpcTimeoutMillis, threadConfig } = params;
  const resumeConfig =
    threadConfig === undefined
      ? params.resumeConfig
      : withCodexConfig(threadConfig, params.resumeConfig ?? {});
  let threadId: string | undefined;
  let fellBackToFreshSession = false;

  if (input.nativeSessionRef !== null) {
    try {
      const racedResume = await raceWithAbort(
        transport.request(
          params.reopen === true ? "thread/fork" : "thread/resume",
          buildCodexThreadParams(input, policy, {
            threadId: input.nativeSessionRef,
            ...(resumeConfig !== undefined ? { config: resumeConfig } : {}),
          }),
          rpcTimeoutMillis,
        ),
        abortSignal,
      );
      if (racedResume.aborted) {
        return null;
      }
      threadId = extractThreadId(racedResume.value);
      if (threadId === undefined && params.reopen === true) {
        throw new Error("codex_thread_id_missing");
      }
      threadId ??= input.nativeSessionRef;
    } catch (resumeError) {
      if (
        isJsonRpcTransportFailure(transport, resumeError) ||
        isCodexNonRetryableResumeError(resumeError)
      ) {
        throw resumeError;
      }
      threadId = undefined;
      fellBackToFreshSession = true;
    }
  }

  if (threadId === undefined) {
    const dynamicTools = hasStudioTools(input) ? buildCodexDynamicTools(input) : undefined;
    const racedStart = await raceWithAbort(
      transport.request(
        "thread/start",
        buildCodexThreadParams(input, policy, {
          ...(dynamicTools !== undefined ? { dynamicTools } : {}),
          ...(threadConfig !== undefined ? { config: threadConfig } : {}),
        }),
        rpcTimeoutMillis,
      ),
      abortSignal,
    );
    if (racedStart.aborted) {
      return null;
    }
    threadId = extractThreadId(racedStart.value);
  }

  if (threadId === undefined) {
    throw new Error("codex_thread_id_missing");
  }
  return { threadId, fellBackToFreshSession };
};

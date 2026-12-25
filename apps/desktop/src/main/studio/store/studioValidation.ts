import {
  isSafeModelOptionToken,
  runnerModelOptionLimits,
  RunTarget,
  StudioApprovalDecision,
  StudioApprovalKind,
  StudioAttachmentRef,
  StudioChatAccess,
  StudioChatStatus,
  StudioCodebaseOrigin,
  StudioCodebaseStorageSetting,
  StudioMaxRunningThreads,
  StudioLibraryFileFilter,
  StudioLibraryFileOrigin,
  StudioPlan,
  StudioProvider,
  StudioProviderSessionStatus,
  StudioRunOrigin,
  StudioProjectInstructions,
  StudioProjectName,
  StudioProjectTintIndex,
  StudioRunStatus,
  type StudioScope,
  StudioThreadMessageKind,
  StudioTitleModelSetting,
  StudioTerminalRunStatus,
} from "@zeke/shared";
import { isUtcInstantText } from "@zeke/shared/utcInstants";
import { Schema } from "effect";
import { StudioInvalidInputError, type StudioInvalidInputEntity } from "./studioStoreErrors.ts";

/**
 * Write-boundary input validators for `StudioStore`. Rejecting malformed caller
 * arguments before SQL execution keeps `StudioStoreCorruptError` strictly
 * reserved for on-disk database corruption.
 */

const invalid = (entity: StudioInvalidInputEntity, field: string, reason: string): never => {
  throw new StudioInvalidInputError({ entity, field, reason });
};

const decodeIsRunTarget = Schema.is(RunTarget);
const fakeAdapterStoreExtraKeys: ReadonlySet<string> = new Set([
  "fakeScenario",
  "fakeApprovalId",
  "documentOpsSteps",
]);
const forbiddenExtraKeys: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const maxRunTargetExtraJsonBytes = 64 * 1024;

export const isRunTarget = (value: unknown): value is RunTarget => {
  if (!decodeIsRunTarget(value)) {
    return false;
  }
  const extra = value.options.extra;
  if (extra === undefined) {
    return true;
  }
  let optionCount = 0;
  for (const [key, entryValue] of Object.entries(extra)) {
    if (forbiddenExtraKeys.has(key)) {
      return false;
    }
    if (
      fakeAdapterStoreExtraKeys.has(key) &&
      process.env.NODE_ENV === "test" &&
      process.env.ZEKE_APP_IS_PACKAGED !== "1"
    ) {
      continue;
    }
    if (
      !isSafeModelOptionToken(key) ||
      !isSafeModelOptionToken(entryValue) ||
      optionCount >= runnerModelOptionLimits.maxOptionsPerModel
    ) {
      return false;
    }
    optionCount += 1;
  }
  try {
    return Buffer.byteLength(JSON.stringify(extra), "utf8") <= maxRunTargetExtraJsonBytes;
  } catch {
    return false;
  }
};
export const isStudioPlan = Schema.is(StudioPlan);
export const isStudioAttachmentRef = Schema.is(StudioAttachmentRef);
export const isStudioChatStatus = Schema.is(StudioChatStatus);
export const isStudioChatAccess = Schema.is(StudioChatAccess);
export const isStudioThreadMessageKind = Schema.is(StudioThreadMessageKind);
export const isStudioRunOrigin = Schema.is(StudioRunOrigin);
export const isStudioRunStatus = Schema.is(StudioRunStatus);
export const isStudioTerminalRunStatus = Schema.is(StudioTerminalRunStatus);
export const isStudioApprovalKind = Schema.is(StudioApprovalKind);
export const isStudioApprovalDecision = Schema.is(StudioApprovalDecision);
export const isStudioProvider = Schema.is(StudioProvider);
export const isStudioProviderSessionStatus = Schema.is(StudioProviderSessionStatus);
export const isStudioLibraryFileFilter = Schema.is(StudioLibraryFileFilter);
export const isStudioLibraryFileOrigin = Schema.is(StudioLibraryFileOrigin);
export const isStudioProjectName = Schema.is(StudioProjectName);
export const isStudioProjectInstructions = Schema.is(StudioProjectInstructions);
export const isStudioProjectTintIndex = Schema.is(StudioProjectTintIndex);
export const isStudioTitleModelSetting = Schema.is(StudioTitleModelSetting);
export const isStudioCodebaseOrigin = Schema.is(StudioCodebaseOrigin);
export const isStudioMaxRunningThreads = Schema.is(StudioMaxRunningThreads);
export const isStudioCodebaseStorageSetting = Schema.is(StudioCodebaseStorageSetting);

export const assertNonEmptyId = (
  entity: StudioInvalidInputEntity,
  field: string,
  value: unknown,
): void => {
  if (typeof value !== "string" || value.length < 1 || value.length > 128) {
    invalid(entity, field, "expected_non_empty_id");
  }
};

export const assertOptionalId = (
  entity: StudioInvalidInputEntity,
  field: string,
  value: unknown,
): void => {
  if (value !== undefined) {
    assertNonEmptyId(entity, field, value);
  }
};

export const assertNullableId = (
  entity: StudioInvalidInputEntity,
  field: string,
  value: unknown,
): void => {
  if (value !== undefined && value !== null) {
    assertNonEmptyId(entity, field, value);
  }
};

export const assertBoundedString = (
  entity: StudioInvalidInputEntity,
  field: string,
  value: unknown,
  min: number,
  max: number,
): void => {
  if (typeof value !== "string" || value.length < min || value.length > max) {
    invalid(entity, field, `expected_string_${min}_to_${max}`);
  }
};

export const assertOptionalBoundedString = (
  entity: StudioInvalidInputEntity,
  field: string,
  value: unknown,
  min: number,
  max: number,
): void => {
  if (value !== undefined) {
    assertBoundedString(entity, field, value, min, max);
  }
};

export const assertNullableBoundedString = (
  entity: StudioInvalidInputEntity,
  field: string,
  value: unknown,
  min: number,
  max: number,
): void => {
  if (value !== undefined && value !== null) {
    assertBoundedString(entity, field, value, min, max);
  }
};

export const assertIsoTimestamp = (
  entity: StudioInvalidInputEntity,
  field: string,
  value: unknown,
): void => {
  if (typeof value !== "string" || !isUtcInstantText(value)) {
    invalid(entity, field, "expected_utc_iso_timestamp");
  }
};

export const assertOptionalIsoTimestamp = (
  entity: StudioInvalidInputEntity,
  field: string,
  value: unknown,
): void => {
  if (value !== undefined) {
    assertIsoTimestamp(entity, field, value);
  }
};

export const assertNullableIsoTimestamp = (
  entity: StudioInvalidInputEntity,
  field: string,
  value: unknown,
): void => {
  if (value !== undefined && value !== null) {
    assertIsoTimestamp(entity, field, value);
  }
};

export const assertNonNegativeInt = (
  entity: StudioInvalidInputEntity,
  field: string,
  value: unknown,
): void => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    invalid(entity, field, "expected_non_negative_int");
  }
};

export const assertOptionalNonNegativeInt = (
  entity: StudioInvalidInputEntity,
  field: string,
  value: unknown,
): void => {
  if (value !== undefined) {
    assertNonNegativeInt(entity, field, value);
  }
};

export const assertPositiveInt = (
  entity: StudioInvalidInputEntity,
  field: string,
  value: unknown,
): void => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    invalid(entity, field, "expected_positive_int");
  }
};

export const assertGuard = (
  entity: StudioInvalidInputEntity,
  field: string,
  reason: string,
  guard: (value: unknown) => boolean,
  value: unknown,
): void => {
  if (!guard(value)) {
    invalid(entity, field, reason);
  }
};

export const assertAttachments = (
  entity: StudioInvalidInputEntity,
  field: string,
  attachments: unknown,
): void => {
  if (!Array.isArray(attachments) || !attachments.every(isStudioAttachmentRef)) {
    invalid(entity, field, "invalid_attachments");
  }
};

export const assertNullableRecord = (
  entity: StudioInvalidInputEntity,
  field: string,
  value: unknown,
): void => {
  if (
    value !== undefined &&
    value !== null &&
    (typeof value !== "object" || Array.isArray(value))
  ) {
    invalid(entity, field, "expected_record");
  }
};

export const assertStudioScope = (scope: StudioScope): void => {
  assertNonEmptyId("scope", "accountId", scope.accountId);
  assertNonEmptyId("scope", "workspaceId", scope.workspaceId);
};

export const stringifyJsonInput = (
  entity: StudioInvalidInputEntity,
  field: string,
  value: unknown,
): string => {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? "null" : serialized;
  } catch {
    return invalid(entity, field, "not_json_serializable");
  }
};

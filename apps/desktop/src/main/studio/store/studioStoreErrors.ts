import { Schema } from "effect";

/**
 * Typed failures for `StudioStore`.
 *
 * Unlike the disposable server `Cache`, Studio owns authoritative local user
 * history. Corrupt or future-schema database files are never silently wiped or
 * renamed away: callers receive a typed error carrying the intact `dbPath` so
 * the UI can present an explicit recovery path.
 *
 * Errors never include message or chat content.
 */

export class StudioStoreCorruptError extends Schema.TaggedError<
  StudioStoreCorruptError,
  { readonly brand: unique symbol }
>()("StudioStoreCorruptError", {
  dbPath: Schema.String,
  reason: Schema.String,
  code: Schema.optionalKey(Schema.String),
}) {}

export class StudioStoreVersionError extends Schema.TaggedError<
  StudioStoreVersionError,
  { readonly brand: unique symbol }
>()("StudioStoreVersionError", {
  dbPath: Schema.String,
  foundVersion: Schema.Int,
  supportedVersion: Schema.Int,
}) {}

export class StudioStoreIOError extends Schema.TaggedError<
  StudioStoreIOError,
  { readonly brand: unique symbol }
>()("StudioStoreIOError", {
  dbPath: Schema.String,
  operation: Schema.String,
  code: Schema.optionalKey(Schema.String),
}) {}

export class StudioIdempotencyConflictError extends Schema.TaggedError<
  StudioIdempotencyConflictError,
  { readonly brand: unique symbol }
>()("StudioIdempotencyConflictError", {
  clientRequestId: Schema.String,
}) {}

export const studioInvalidInputEntities = [
  "scope",
  "chat",
  "message",
  "run",
  "run_event",
  "approval",
  "provider_session",
  "library_file",
  "library_file_version",
  "pending_publish",
  "project",
  "project_codebase",
  "settings",
  "library_file_checkpoint",
  "coding_turn_snapshot",
  "thread_message",
  "connection",
  "connection_activity",
] as const;
export type StudioInvalidInputEntity = (typeof studioInvalidInputEntities)[number];

export class StudioInvalidInputError extends Schema.TaggedError<
  StudioInvalidInputError,
  { readonly brand: unique symbol }
>()("StudioInvalidInputError", {
  entity: Schema.Literals(studioInvalidInputEntities),
  field: Schema.String,
  reason: Schema.String,
}) {}

export class StudioInvalidTransitionError extends Schema.TaggedError<
  StudioInvalidTransitionError,
  { readonly brand: unique symbol }
>()("StudioInvalidTransitionError", {
  entity: Schema.Literals([
    "run",
    "approval",
    "message",
    "thread_message",
    "workspace_send",
    "space_edit",
  ]),
  id: Schema.String,
  from: Schema.String,
  to: Schema.String,
  reason: Schema.String,
}) {}

export class StudioNotFoundError extends Schema.TaggedError<
  StudioNotFoundError,
  { readonly brand: unique symbol }
>()("StudioNotFoundError", {
  entity: Schema.Literals([
    "chat",
    "message",
    "run",
    "approval",
    "provider_session",
    "library_file",
    "project",
    "project_codebase",
    "thread_message",
    "workspace_send",
    "space_edit",
  ]),
  id: Schema.String,
}) {}

export type StudioStoreError =
  | StudioStoreCorruptError
  | StudioStoreVersionError
  | StudioStoreIOError
  | StudioIdempotencyConflictError
  | StudioInvalidInputError
  | StudioInvalidTransitionError
  | StudioNotFoundError;

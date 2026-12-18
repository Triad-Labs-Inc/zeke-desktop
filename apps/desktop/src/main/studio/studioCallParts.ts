import { AccountId, StudioFileId, WorkspaceId } from "@zeke/shared";
import { Schema } from "effect";
import { isSafeIdSegment } from "../../studio/fsHelpers.ts";

/**
 * What Studio's window calls and their main-process work share: the
 * Schemas the IPC handlers check a file id and a stale-request scope with,
 * and the answer a Studio store failure stands in as inside `inActiveScope`.
 */

/** A Studio file id that is also safe as a single path segment. */
export const SafeStudioFileId = StudioFileId.pipe(
  Schema.check(Schema.makeFilter((value) => isSafeIdSegment(value), { title: "SafeStudioFileId" })),
);

/** The scope a window call names: a guard against a stale request only. */
export const ExpectedScope = Schema.Struct({ accountId: AccountId, workspaceId: WorkspaceId });

/** A Studio store failure, as an `inActiveScope` answer; its message is never shown. */
export const studioStoreFailed = { ok: false, error: "storage_error", message: "" } as const;

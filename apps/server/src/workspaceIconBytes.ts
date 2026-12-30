import { WorkspaceIconRefused, WorkspacesUnavailable } from "@zeke/shared/Server";
import {
  type WorkspaceIconKind,
  type WorkspaceIconProblem,
  workspaceIconSentences,
} from "@zeke/shared/workspaceIcons";
import { Effect } from "effect";
import { type FileStore, workspaceIconKey } from "./FileStore.ts";

/**
 * The bytes of a workspace's picture in the message files' store, for the
 * routes (`workspaceIconRoutes.ts`) and the picture Slack gives when the
 * workspace is connected (`slack/slackTeamIcon.ts`). The order is always:
 * new bytes under a new key, then the row names them (`@zeke/db`'s
 * `workspaceIcons.ts`), then the bytes the row no longer names are
 * deleted. So a row never names missing bytes; a deletion that fails
 * leaves bytes nothing names, and is logged.
 *
 * Nothing here logs a key, an id or a byte.
 */

/** The refusal of bytes that cannot be a workspace's picture. */
export const workspaceIconRefusalOf = (problem: WorkspaceIconProblem) =>
  new WorkspaceIconRefused({ reason: problem, message: workspaceIconSentences[problem] });

/** A store that cannot be reached: the usual 503 body. */
export const iconStoreUnavailable = new WorkspacesUnavailable({
  message: "The workspace picture cannot be stored or read right now. Try again in a moment.",
});

/** Stores checked bytes of `kind` under a new key of the workspace, and answers the key. */
export const putWorkspaceIcon = (
  store: FileStore["Service"],
  input: {
    readonly workspaceId: string;
    readonly kind: WorkspaceIconKind;
    readonly bytes: Uint8Array;
  },
) =>
  Effect.gen(function* () {
    const key = workspaceIconKey(input.workspaceId, crypto.randomUUID(), input.kind);
    yield* store.put(key, input.bytes);
    return key;
  });

/** Deletes picture bytes no row names any more. Never fails; a failure is logged. */
export const removeWorkspaceIconBytes = (
  store: FileStore["Service"],
  key: string | null,
): Effect.Effect<void> =>
  key === null
    ? Effect.void
    : store
        .remove([key])
        .pipe(
          Effect.catch(() =>
            Effect.logWarning(
              "A workspace picture's old bytes could not be deleted; they are left unnamed.",
            ),
          ),
        );

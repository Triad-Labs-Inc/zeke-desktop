import { findWorkspaceIcon, setWorkspaceIconFromSlack, type WorkspaceMember } from "@zeke/db";
import { workspaceIconOf } from "@zeke/shared/workspaceIcons";
import { Effect, Option } from "effect";
import type { FileStore } from "../FileStore.ts";
import { putWorkspaceIcon, removeWorkspaceIconBytes } from "../workspaceIconBytes.ts";
import type { SlackApi } from "./slackApi.ts";
import type { SlackTokenVault } from "./slackTokenVault.ts";
import type { RunDatabase } from "./slackTypes.ts";

/**
 * The Slack workspace's picture, taken as the workspace's own when an
 * owner or admin connects the workspace to Slack, if it has none and
 * nobody removed one:
 *
 * 1. our row first: a picture, or a removal, means nothing is asked of
 *    Slack;
 * 2. `team.info` with the connecting person's own token (`team:read`,
 *    which every connection grants); Slack's default picture
 *    (`image_default`) is never taken;
 * 3. the picture from Slack's picture hosts only, bounded and read by its
 *    bytes (`teamIconImage`, then `workspaceIconOf`);
 * 4. stored under a new key, then named by the row only if it still has
 *    none and no removal (`setWorkspaceIconFromSlack`, one statement), so
 *    a picture chosen or removed meanwhile wins and the bytes go.
 *
 * Never fails: connecting Slack never fails for a picture. Nothing here
 * logs an address, an id or a byte.
 */
export interface SlackTeamIconDeps {
  readonly run: RunDatabase;
  readonly slackApi: SlackApi;
  /** Where the bytes go (the message files' store). */
  readonly store: FileStore["Service"];
  readonly withAccountToken: SlackTokenVault["withAccountToken"];
}

/** Imports the picture for the workspace `member` just connected; answers whether it did. */
export const makeSlackTeamIconImport =
  ({ run, slackApi, store, withAccountToken }: SlackTeamIconDeps) =>
  (member: WorkspaceMember): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const current = yield* run(findWorkspaceIcon(member));
      if (current.key !== null || current.dismissed) {
        return false;
      }
      const address = yield* withAccountToken(member, slackApi.teamIconAddress);
      if (Option.isNone(address) || address.value === null) {
        return false;
      }
      const picture = yield* slackApi.teamIconImage(address.value);
      const icon = workspaceIconOf(picture.bytes);
      if ("problem" in icon) {
        return false;
      }
      const key = yield* putWorkspaceIcon(store, {
        workspaceId: member.workspaceId,
        kind: icon.kind,
        bytes: picture.bytes,
      });
      // A database failure deletes nothing: the update may have committed.
      const taken = yield* run(setWorkspaceIconFromSlack(member, key));
      if (!taken) {
        yield* removeWorkspaceIconBytes(store, key);
      }
      return taken;
    }).pipe(
      Effect.catch(() =>
        Effect.logInfo("The Slack workspace's picture was not imported; connecting goes on.").pipe(
          Effect.as(false),
        ),
      ),
      Effect.withSpan("importSlackTeamIcon"),
    );

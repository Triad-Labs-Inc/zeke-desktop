import { Effect } from "effect";
import { type AgentWorkspace, lockAgentWorkspace } from "./agentConnections.ts";
import type { Transaction } from "./Database.ts";
import { type DocAgentCallToOpen, openDocAgentCallChecked } from "./docAgentRuns.ts";
import { readSummary } from "./docReads.ts";
import { type DocAccess, NoDocAccess } from "./docs.ts";
import { createDocInSpaceChecked, type DocToCreateInSpace } from "./spaceDocs.ts";
import { NoSpaceAccess, type SpaceAccess } from "./spaces.ts";

/**
 * What a connected agent writes in Spaces, as its person: Studio's own
 * operations, which lock the person's member row and read their role again,
 * and then, in the same transaction, whether the agent may still edit. So
 * nothing is created, and no call reaches a doc's room, after the person
 * turned editing off, disconnected the agent or left, or after an admin turned
 * agents off. The room itself changes a doc's text only once this has
 * committed: a call let through here is done, whatever is turned off meanwhile.
 */

const isTheirs = (
  { member }: AgentWorkspace,
  access: { readonly workspaceId: string; readonly userId: string },
) => access.workspaceId === member.workspaceId && access.userId === member.userId;

/** `openDocAgentCall` for a connected agent. */
export const openDocCallAsAgent = (
  workspace: AgentWorkspace,
  access: DocAccess,
  input: DocAgentCallToOpen,
) =>
  isTheirs(workspace, access)
    ? openDocAgentCallChecked(access, input, (tx) =>
        lockAgentWorkspace(tx, workspace, "canEdit"),
      ).pipe(Effect.withSpan("openDocCallAsAgent"))
    : Effect.fail(new NoDocAccess());

/**
 * `createDocInSpace` for a connected agent. Asked again with the same `id`,
 * it answers the doc it made before, wherever that is by now. Two at once
 * wait for each other at the person's member row.
 */
export const createDocAsAgent = (
  workspace: AgentWorkspace,
  space: SpaceAccess,
  input: DocToCreateInSpace & { readonly id: string },
) =>
  isTheirs(workspace, space)
    ? createDocInSpaceChecked(space, input, (tx: Transaction) =>
        Effect.gen(function* () {
          yield* lockAgentWorkspace(tx, workspace, "canEdit");
          const known = yield* readSummary(tx, space.workspaceId, space.userId, input.id);
          return known ?? null;
        }),
      ).pipe(Effect.withSpan("createDocAsAgent"))
    : Effect.fail(new NoSpaceAccess());

import type { MembersViewEncoded } from "@zeke/shared";
import { useCallback } from "react";
import { type MainProcessActions, useMainProcessView } from "./useMainProcessView.ts";
import type { AccountWorkspace } from "./workspaces.ts";

export type WorkspaceMembers = NonNullable<MembersViewEncoded["workspace"]>;
export type Member = WorkspaceMembers["members"][number];
export type Invite = NonNullable<WorkspaceMembers["invites"]>[number];

export type MembersController = MainProcessActions<MembersViewEncoded>;

/**
 * {@link MembersController} plus `actView`, which resolves to the returned
 * view so invite forms can inspect batch outcomes directly.
 */
export interface MembersPageController extends MembersController {
  readonly actView: (
    call: () => Promise<MembersViewEncoded>,
  ) => Promise<MembersViewEncoded | undefined>;
}

const getMembers = () => window.zeke.getMembers();
const onMembersChanged = (listener: (view: MembersViewEncoded) => void) =>
  window.zeke.onMembersChanged(listener);

/** The people and invite links of the selected workspace. */
export function useMembers(): MembersPageController {
  const {
    view,
    notice,
    act: actView,
  } = useMainProcessView("members", getMembers, onMembersChanged);
  const act = useCallback(
    async (call: () => Promise<MembersViewEncoded>) => {
      const next = await actView(call);
      return next !== undefined && next.notice === null;
    },
    [actView],
  );
  return { view, notice, act, actView };
}

/**
 * The members view, only when it is about `entry`, the workspace on screen:
 * a view the main process has not replaced yet never leaks another workspace's
 * people.
 */
export function membersOf(
  members: MembersController,
  entry: AccountWorkspace,
): WorkspaceMembers | undefined {
  const current = members.view?.workspace;
  return current !== null &&
    current !== undefined &&
    current.accountId === entry.accountId &&
    current.workspaceId === entry.workspace.id
    ? current
    : undefined;
}

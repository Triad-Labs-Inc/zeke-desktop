import type { MembersViewEncoded } from "@zeke/shared";
import { useCallback } from "react";
import { type MainProcessActions, useMainProcessView } from "./useMainProcessView.ts";

export type WorkspaceMembers = NonNullable<MembersViewEncoded["workspace"]>;
export type Member = WorkspaceMembers["members"][number];
export type Invite = NonNullable<WorkspaceMembers["invites"]>[number];

export type MembersController = MainProcessActions<MembersViewEncoded>;

/**
 * {@link MembersController} plus `actView`, which resolves to the returned
 * view so the email invite form can inspect `emailInviteOutcome` directly.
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

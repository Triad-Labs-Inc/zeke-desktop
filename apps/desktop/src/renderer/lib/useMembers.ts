import type { MembersViewEncoded } from "@zeke/shared";
import { type MainProcessActions, useMainProcessActions } from "./useMainProcessView.ts";

export type WorkspaceMembers = NonNullable<MembersViewEncoded["workspace"]>;
export type Member = WorkspaceMembers["members"][number];
export type Invite = NonNullable<WorkspaceMembers["invites"]>[number];

export type MembersController = MainProcessActions<MembersViewEncoded>;

const getMembers = () => window.zeke.getMembers();
const onMembersChanged = (listener: (view: MembersViewEncoded) => void) =>
  window.zeke.onMembersChanged(listener);

/** The people and invite links of the selected workspace (see `useMainProcessActions`). */
export function useMembers(): MembersController {
  return useMainProcessActions("members", getMembers, onMembersChanged);
}

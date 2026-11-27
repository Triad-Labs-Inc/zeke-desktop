import type { MembersViewEncoded } from "@zeke/shared";
import { useCallback } from "react";
import { useMainProcessView } from "./useMainProcessView.ts";

export type WorkspaceMembers = NonNullable<MembersViewEncoded["workspace"]>;
export type Member = WorkspaceMembers["members"][number];
export type Invite = NonNullable<WorkspaceMembers["invites"]>[number];

export interface MembersController {
  /** The main process's latest view; `undefined` until it first answers. */
  readonly view: MembersViewEncoded | undefined;
  /** A problem reaching the main process, or the view's own notice. */
  readonly notice: string | null;
  /**
   * Runs one `window.zeke` members call and shows the view it answers
   * with. Resolves to `true` when the call finished without a problem, so
   * a dialog knows it can close. Returns the promise, so a Button stays
   * pending until it settles.
   */
  readonly act: (call: () => Promise<MembersViewEncoded>) => Promise<boolean>;
}

const getMembers = () => window.zeke.getMembers();
const onMembersChanged = (listener: (view: MembersViewEncoded) => void) =>
  window.zeke.onMembersChanged(listener);

/** The people and invite links of the selected workspace (see `useMainProcessView`). */
export function useMembers(): MembersController {
  const { view, notice, act } = useMainProcessView("members", getMembers, onMembersChanged);
  const actOnMembers = useCallback(
    async (call: () => Promise<MembersViewEncoded>) => {
      const next = await act(call);
      return next !== undefined && next.notice === null;
    },
    [act],
  );
  return { view, notice, act: actOnMembers };
}

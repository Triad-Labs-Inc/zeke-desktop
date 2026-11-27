import type { JoinViewEncoded } from "@zeke/shared";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";

export type JoinController = MainProcessView<JoinViewEncoded>;
export type PendingInvite = NonNullable<JoinViewEncoded["invite"]>;

const getJoin = () => window.zeke.getJoin();
const onJoinChanged = (listener: (view: JoinViewEncoded) => void) =>
  window.zeke.onJoinChanged(listener);

/**
 * The invite being joined, from the main process (see `useMainProcessView`).
 * The window never sees its code.
 */
export function useJoin(): JoinController {
  return useMainProcessView("join", getJoin, onJoinChanged);
}

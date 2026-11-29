import type { UpdatesViewEncoded } from "@zeke/shared";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";

export type UpdatesController = MainProcessView<UpdatesViewEncoded>;

const getUpdates = () => window.zeke.getUpdates();
const onUpdatesChanged = (listener: (view: UpdatesViewEncoded) => void) =>
  window.zeke.onUpdatesChanged(listener);

/** Where updating the app is, and its setting, from the main process (see `useMainProcessView`). */
export function useUpdates(): UpdatesController {
  return useMainProcessView("updates", getUpdates, onUpdatesChanged);
}

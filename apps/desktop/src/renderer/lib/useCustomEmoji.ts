import type { CustomEmojiViewEncoded } from "@zeke/shared";
import { useState } from "react";
import {
  customEmojiDefaultLabel,
  type CustomEmojiSet,
  customEmojiSetKeyOf,
  customEmojiSetOf,
} from "./customEmoji.ts";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";

export type WorkspaceCustomEmoji = NonNullable<CustomEmojiViewEncoded["workspace"]>;
export type CustomEmojiItem = WorkspaceCustomEmoji["emoji"][number];

export interface CustomEmojiController extends MainProcessView<CustomEmojiViewEncoded> {
  /** The workspace's emoji for `CustomEmojiContext`, the same object while they draw the same. */
  readonly set: CustomEmojiSet;
}

const getCustomEmoji = () => window.zeke.getCustomEmoji();
const onCustomEmojiChanged = (listener: (view: CustomEmojiViewEncoded) => void) =>
  window.zeke.onCustomEmojiChanged(listener);

/**
 * The selected workspace's custom emoji (see `useMainProcessView`), and
 * the set (its picker section named `workspaceName`), and
 * the set the leaves that draw a `:name:` read: rebuilt only when what it
 * draws changes, so an add's progress or an import's count renders no
 * message.
 */
export function useCustomEmoji(workspaceName: string | undefined): CustomEmojiController {
  const controller = useMainProcessView("custom emoji", getCustomEmoji, onCustomEmojiChanged);
  const label = workspaceName ?? customEmojiDefaultLabel;
  const [held, setHeld] = useState(() => ({
    view: controller.view,
    label,
    key: customEmojiSetKeyOf(controller.view, label),
    set: customEmojiSetOf(controller.view, label),
  }));
  // Fast path: when neither the IPC view reference nor the label changed,
  // skip the O(E) `JSON.stringify` key computation completely.
  if (held.view === controller.view && held.label === label) {
    return { ...controller, set: held.set };
  }
  const key = customEmojiSetKeyOf(controller.view, label);
  if (held.key === key) {
    const kept = { view: controller.view, label, key, set: held.set };
    setHeld(kept);
    return { ...controller, set: held.set };
  }
  // A new set only when what it draws changed (React's way of keeping
  // state in step with what it is derived from, during the render).
  const next = { view: controller.view, label, key, set: customEmojiSetOf(controller.view, label) };
  setHeld(next);
  return { ...controller, set: next.set };
}

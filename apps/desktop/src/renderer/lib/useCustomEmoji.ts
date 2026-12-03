import type { CustomEmojiViewEncoded } from "@zeke/shared";
import { useState } from "react";
import { type CustomEmojiSet, customEmojiSetKeyOf, customEmojiSetOf } from "./customEmoji.ts";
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
 * the set the leaves that draw a `:name:` read: rebuilt only when what it
 * draws changes, so an add's progress or an import's count renders no
 * message.
 */
export function useCustomEmoji(): CustomEmojiController {
  const controller = useMainProcessView("custom emoji", getCustomEmoji, onCustomEmojiChanged);
  const key = customEmojiSetKeyOf(controller.view);
  const [held, setHeld] = useState(() => ({ key, set: customEmojiSetOf(controller.view) }));
  if (held.key === key) {
    return { ...controller, set: held.set };
  }
  // A new set only when what it draws changed (React's way of keeping
  // state in step with what it is derived from, during the render).
  const next = { key, set: customEmojiSetOf(controller.view) };
  setHeld(next);
  return { ...controller, set: next.set };
}

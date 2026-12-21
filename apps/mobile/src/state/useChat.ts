import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useChatServices } from "./AppSessionProvider.tsx";
import type { SearchScope } from "../lib/searchModel.ts";
import { createChannelController } from "./channelController.ts";
import { createPinsController } from "./pinsController.ts";
import { createSearchController } from "./searchController.ts";
import { createThreadController } from "./threadController.ts";

/**
 * The chat controllers for a screen: made once for the screen's place
 * (callers key the screen by it), started while it shows, and its
 * snapshot re-rendered on every change.
 */

/** `targetMessageId`: the message the screen opens at (fixed for the screen's life). */
export const useChannelChat = (channelId: string, targetMessageId: string | null = null) => {
  const services = useChatServices();
  const [controller] = useState(() =>
    createChannelController(services, channelId, { targetMessageId }),
  );
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  useFocusEffect(
    useCallback(() => {
      controller.setFocused(true);
      return () => controller.setFocused(false);
    }, [controller]),
  );
  const chat = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { chat, actions: controller };
};

/** `target`: the reply the screen opens at (fixed for the screen's life). */
export const useThreadChat = (
  channelId: string,
  parentMessageId: string,
  target: { readonly messageId: string; readonly sequence: number | null } | null = null,
) => {
  const services = useChatServices();
  const [controller] = useState(() =>
    createThreadController(services, channelId, parentMessageId, {
      targetMessageId: target?.messageId ?? null,
      targetSequence: target?.sequence ?? null,
    }),
  );
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  const thread = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { thread, actions: controller };
};

/**
 * The Search screen's controller: fresh for each Search screen, reset with
 * the workspace. `scope`: the channel a channel's Search button opened it in
 * (fixed for the screen's life; the screen can take it off).
 */
export const useWorkspaceSearch = (scope: SearchScope | null = null) => {
  const services = useChatServices();
  const [controller] = useState(() => createSearchController(services, { scope }));
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  const search = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { search, actions: controller };
};

/** A channel's Pinned sheet: its pins read while `open`, and let go when it closes. */
export const useChannelPins = (channelId: string, open: boolean) => {
  const services = useChatServices();
  const [controller] = useState(() => createPinsController(services, channelId));
  useEffect(() => {
    if (!open) {
      return undefined;
    }
    controller.start();
    return () => controller.stop();
  }, [controller, open]);
  const pins = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { pins, actions: controller };
};

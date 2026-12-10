import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useChatServices } from "./AppSessionProvider.tsx";
import { createChannelController } from "./channelController.ts";
import { createSearchController } from "./searchController.ts";
import { createThreadController } from "./threadController.ts";
import { createThreadsController } from "./threadsController.ts";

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

export const useThreadsList = () => {
  const services = useChatServices();
  const [controller] = useState(() => createThreadsController(services));
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  const threads = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { threads, actions: controller };
};

/** The Search screen's controller: fresh for each Search screen, reset with the workspace. */
export const useWorkspaceSearch = () => {
  const services = useChatServices();
  const [controller] = useState(() => createSearchController(services));
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  const search = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { search, actions: controller };
};

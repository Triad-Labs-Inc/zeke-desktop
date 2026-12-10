import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useManagementServices, useWorkspaceRole } from "./AppSessionProvider.tsx";
import { createChannelDetailsController } from "./channelDetailsController.ts";
import { createChannelsBrowseController } from "./channelsBrowseController.ts";
import { createInvitesController } from "./invitesController.ts";

/**
 * The controllers of Browse channels, a channel's details and Invite
 * people: made once for the screen (callers key a details screen by its
 * channel), started while it shows, re-rendered on every change. Browse
 * and Invite people load once the person's role is known, as it can
 * arrive after the screen opened.
 */

export const useChannelsBrowse = () => {
  const services = useManagementServices();
  const role = useWorkspaceRole();
  const [controller] = useState(() => createChannelsBrowseController(services));
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  useEffect(() => {
    controller.roleChanged(role);
  }, [controller, role]);
  // Coming back from a channel's details, which may have archived or
  // unarchived one, shows the list as it is now.
  const focusedBefore = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (focusedBefore.current) {
        void controller.reload();
      }
      focusedBefore.current = true;
    }, [controller]),
  );
  const browse = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { browse, actions: controller };
};

export const useChannelDetails = (channelId: string) => {
  const services = useManagementServices();
  const [controller] = useState(() => createChannelDetailsController(services, channelId));
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  const details = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { details, actions: controller };
};

export const useInvites = () => {
  const services = useManagementServices();
  const role = useWorkspaceRole();
  const [controller] = useState(() => createInvitesController(services));
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  useEffect(() => {
    controller.roleChanged(role);
  }, [controller, role]);
  const invites = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { invites, actions: controller };
};

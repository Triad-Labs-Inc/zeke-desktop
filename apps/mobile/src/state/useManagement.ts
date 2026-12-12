import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  useManagementServices,
  useSettingsServices,
  useWorkspaceRole,
} from "./AppSessionProvider.tsx";
import { createChannelDetailsController } from "./channelDetailsController.ts";
import { createChannelsBrowseController } from "./channelsBrowseController.ts";
import { createDocAdminController } from "./docAdminController.ts";
import { createInvitesController } from "./invitesController.ts";
import { createMembersController } from "./membersController.ts";
import { createWorkspaceSettingsController } from "./workspaceSettingsController.ts";

/**
 * The controllers of Browse channels, a channel's details, Invite people,
 * Workspace settings and Members: made once for the screen (callers key a
 * details screen by its channel), started while it shows, re-rendered on
 * every change. Browse and Invite people load once the person's role is
 * known, as it can arrive after the screen opened.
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

/** Workspace settings' controller: storage loads once the role allows it. */
export const useWorkspaceSettings = () => {
  const services = useSettingsServices();
  const role = useWorkspaceRole();
  const [controller] = useState(() => createWorkspaceSettingsController(services));
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  useEffect(() => {
    controller.roleChanged(role);
  }, [controller, role]);
  const settings = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { settings, actions: controller };
};

/**
 * Workspace settings › Docs' controller (Paper M19): the list loads once
 * the role allows it, and again each time the screen comes back into view.
 */
export const useDocAdmin = () => {
  const services = useSettingsServices();
  const role = useWorkspaceRole();
  const [controller] = useState(() => createDocAdminController(services));
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  useEffect(() => {
    controller.roleChanged(role);
  }, [controller, role]);
  const focusedBefore = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (focusedBefore.current) {
        void controller.reload();
      }
      focusedBefore.current = true;
    }, [controller]),
  );
  const docLinks = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { docLinks, actions: controller };
};

/** The Members screen's controller of changes to people. */
export const useMembers = () => {
  const services = useManagementServices();
  const [controller] = useState(() => createMembersController(services));
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  const members = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { members, actions: controller };
};

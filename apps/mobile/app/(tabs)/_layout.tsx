import { canBrowseChannels } from "@zeke/shared/workspacePermissions";
import { Tabs } from "expo-router";
import type { BottomTabBarProps } from "expo-router/tabs";
import { useCallback, useMemo } from "react";
import { inboxTabAccessibilityLabel } from "../../src/lib/inboxModel.ts";
import { rollupAccessibilityLabel, tabBadges } from "../../src/lib/sidebarModel.ts";
import {
  useCurrentWorkspace,
  useInbox,
  useSavedDueCount,
  useThreadsList,
  useWorkspace,
} from "../../src/state/AppSessionProvider.tsx";
import { FloatingDock } from "../../src/ui/FloatingDock.tsx";

const emptyPresence = new Map<string, never>();

/**
 * The workspace shell: Home, DMs and Inbox in the floating dock, and Docs
 * (Spaces) behind its More. Account & Workspace is its own screen
 * (`app/you.tsx`), opened from the avatar at the top right.
 */
export default function WorkspaceTabs() {
  const { workspace } = useWorkspace();
  const { inbox } = useInbox();
  const { threads } = useThreadsList();
  const current = useCurrentWorkspace();
  const mayBrowse = current !== undefined && canBrowseChannels(current.role);
  const includeArchived = current !== undefined && !mayBrowse;
  const badges = useMemo(
    () =>
      tabBadges(
        {
          viewerId: "",
          channels: workspace.channels,
          conversations: workspace.conversations,
          readState: workspace.readState,
          presence: emptyPresence,
          notify: workspace.notify,
        },
        workspace.hiddenConversations,
        inbox.unreadCount,
        includeArchived,
      ),
    [
      workspace.channels,
      workspace.conversations,
      workspace.hiddenConversations,
      workspace.readState,
      workspace.notify,
      inbox.unreadCount,
      includeArchived,
    ],
  );
  const accessibilityLabels = useMemo(
    () => ({
      home: rollupAccessibilityLabel("Home", badges.home),
      dms: rollupAccessibilityLabel("DMs", badges.dms),
      inbox: inboxTabAccessibilityLabel(inbox.unreadCount),
    }),
    [badges, inbox.unreadCount],
  );
  const threadsHaveNews = threads.hasUnread;
  const laterDueCount = useSavedDueCount();

  const tabBar = useCallback(
    (props: BottomTabBarProps) => (
      <FloatingDock
        {...props}
        badges={badges}
        accessibilityLabels={accessibilityLabels}
        threadsHaveNews={threadsHaveNews}
        mayBrowseChannels={mayBrowse}
        laterDueCount={laterDueCount}
      />
    ),
    [badges, accessibilityLabels, threadsHaveNews, mayBrowse, laterDueCount],
  );

  return (
    <Tabs tabBar={tabBar} screenOptions={{ headerShown: false }}>
      <Tabs.Screen name="home" options={{ title: "Home" }} />
      <Tabs.Screen name="dms" options={{ title: "DMs" }} />
      <Tabs.Screen name="inbox" options={{ title: "Inbox" }} />
      <Tabs.Screen name="docs" options={{ title: "Spaces" }} />
    </Tabs>
  );
}

import { canBrowseChannels } from "@zeke/shared/workspacePermissions";
import { Tabs } from "expo-router";
import { createContext, useContext, useMemo } from "react";
import { type ColorValue, StyleSheet, View } from "react-native";
import { inboxTabAccessibilityLabel } from "../../src/lib/inboxModel.ts";
import { rollupAccessibilityLabel, tabBadges, type TabBadges } from "../../src/lib/sidebarModel.ts";
import {
  useAppSession,
  useCurrentWorkspace,
  useInbox,
  useWorkspace,
} from "../../src/state/AppSessionProvider.tsx";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../../src/theme/tokens.ts";
import { Avatar } from "../../src/ui/Avatar.tsx";
import { FileText, House, type Icon, Inbox, MessageCircle } from "../../src/ui/icons.ts";
import { type CountNoun, UnreadMarks } from "../../src/ui/Marks.tsx";

const emptyRollup = { unread: false, mentionCount: 0 } as const;
const emptyPresence = new Map<string, never>();
/** The Inbox counts unread items, not mentions. */
const inboxNoun: CountNoun = ["unread", "unread"];
const TabBadgesContext = createContext<TabBadges>({
  home: emptyRollup,
  dms: emptyRollup,
  inbox: emptyRollup,
});

/** A tab's icon with its clay dot or count at the corner, cut out of the tab bar. */
function TabIcon({
  tab,
  Glyph,
  color,
  focused,
}: {
  readonly tab: keyof TabBadges;
  readonly Glyph: Icon;
  readonly color: ColorValue;
  readonly focused: boolean;
}) {
  const { colors } = useTheme();
  const rollup = useContext(TabBadgesContext)[tab];
  return (
    <View style={styles.icon}>
      <Glyph
        size={22}
        color={color}
        strokeWidth={focused ? iconStroke.strong : iconStroke.regular}
      />
      <View style={styles.mark}>
        <UnreadMarks
          unread={rollup.unread}
          mentionCount={rollup.mentionCount}
          ringColor={colors.surfacePaper}
          {...(tab === "inbox" ? { countNoun: inboxNoun } : {})}
        />
      </View>
    </View>
  );
}

/** The person's own tinted initial, ringed while You is open. */
function YouIcon({ focused }: { readonly focused: boolean }) {
  const { session } = useAppSession();
  const { colors } = useTheme();
  const account = session.account;
  return (
    <View style={styles.icon}>
      <View style={[styles.youRing, { borderColor: focused ? colors.onSurface : "transparent" }]}>
        <Avatar
          name={account?.name ?? "?"}
          tintKey={account?.id ?? null}
          size={youAvatarSize}
          shape="circle"
        />
      </View>
    </View>
  );
}

interface TabIconProps {
  readonly color: ColorValue;
  readonly focused: boolean;
}

const homeIcon = ({ color, focused }: TabIconProps) => (
  <TabIcon tab="home" Glyph={House} color={color} focused={focused} />
);
const dmsIcon = ({ color, focused }: TabIconProps) => (
  <TabIcon tab="dms" Glyph={MessageCircle} color={color} focused={focused} />
);
/** Docs has no badge: nothing in a doc is unread. */
const docsIcon = ({ color, focused }: TabIconProps) => (
  <View style={styles.icon}>
    <FileText
      size={22}
      color={color}
      strokeWidth={focused ? iconStroke.strong : iconStroke.regular}
    />
  </View>
);
const inboxIcon = ({ color, focused }: TabIconProps) => (
  <TabIcon tab="inbox" Glyph={Inbox} color={color} focused={focused} />
);
const youIcon = ({ focused }: TabIconProps) => <YouIcon focused={focused} />;

/** The workspace shell: Home, DMs, Docs, Inbox and You. */
export default function WorkspaceTabs() {
  const { colors } = useTheme();
  const { workspace } = useWorkspace();
  const { inbox } = useInbox();
  const current = useCurrentWorkspace();
  const includeArchived = current !== undefined && !canBrowseChannels(current.role);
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

  return (
    <TabBadgesContext value={badges}>
      <Tabs
        screenOptions={{
          headerShown: false,
          tabBarActiveTintColor: colors.onSurface,
          tabBarInactiveTintColor: colors.secondary,
          tabBarStyle: { backgroundColor: colors.surfacePaper, borderTopColor: colors.border },
          tabBarLabelStyle: { fontSize: 11, fontWeight: "500" },
        }}
      >
        <Tabs.Screen
          name="home"
          options={{
            title: "Home",
            tabBarAccessibilityLabel: rollupAccessibilityLabel("Home", badges.home),
            tabBarIcon: homeIcon,
          }}
        />
        <Tabs.Screen
          name="dms"
          options={{
            title: "DMs",
            tabBarAccessibilityLabel: rollupAccessibilityLabel("DMs", badges.dms),
            tabBarIcon: dmsIcon,
          }}
        />
        <Tabs.Screen
          name="docs"
          options={{
            title: "Docs",
            tabBarAccessibilityLabel: "Docs",
            tabBarIcon: docsIcon,
          }}
        />
        <Tabs.Screen
          name="inbox"
          options={{
            title: "Inbox",
            tabBarAccessibilityLabel: inboxTabAccessibilityLabel(inbox.unreadCount),
            tabBarIcon: inboxIcon,
          }}
        />
        <Tabs.Screen
          name="you"
          options={{
            title: "You",
            tabBarAccessibilityLabel: "You",
            tabBarIcon: youIcon,
          }}
        />
      </Tabs>
    </TabBadgesContext>
  );
}

const youAvatarSize = 24;
const youRingWidth = 1.5;

const styles = StyleSheet.create({
  icon: { width: 32, height: 28, alignItems: "center", justifyContent: "center" },
  mark: { position: "absolute", top: -1, left: 18 },
  youRing: {
    width: youAvatarSize + youRingWidth * 2,
    height: youAvatarSize + youRingWidth * 2,
    borderRadius: youAvatarSize / 2 + youRingWidth,
    borderWidth: youRingWidth,
    alignItems: "center",
    justifyContent: "center",
  },
});

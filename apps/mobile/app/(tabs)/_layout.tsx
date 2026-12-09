import { canBrowseChannels } from "@zeke/shared/workspacePermissions";
import { Tabs } from "expo-router";
import { createContext, useContext } from "react";
import { type ColorValue, StyleSheet, View } from "react-native";
import { inboxTabAccessibilityLabel } from "../../src/lib/inboxModel.ts";
import { rollupAccessibilityLabel, tabBadges, type TabBadges } from "../../src/lib/sidebarModel.ts";
import {
  useAppSession,
  useCurrentWorkspace,
  useInbox,
  useWorkspace,
} from "../../src/state/AppSessionProvider.tsx";
import { sidebarInputOf } from "../../src/state/workspaceController.ts";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { AppText } from "../../src/ui/AppText.tsx";
import { Avatar } from "../../src/ui/Avatar.tsx";
import { type CountNoun, UnreadMarks } from "../../src/ui/Marks.tsx";

const emptyRollup = { unread: false, mentionCount: 0 } as const;
/** The Inbox counts unread items, not mentions. */
const inboxNoun: CountNoun = ["unread", "unread"];
const TabBadgesContext = createContext<TabBadges>({
  home: emptyRollup,
  dms: emptyRollup,
  inbox: emptyRollup,
});

/** A tab's glyph with its clay dot or mention count at the corner. */
function TabIcon({
  tab,
  glyph,
  color,
}: {
  readonly tab: keyof TabBadges;
  readonly glyph: string;
  readonly color: ColorValue;
}) {
  const rollup = useContext(TabBadgesContext)[tab];
  return (
    <View style={styles.icon}>
      <AppText variant="headline" style={{ color }}>
        {glyph}
      </AppText>
      <View style={styles.mark}>
        <UnreadMarks
          unread={rollup.unread}
          mentionCount={rollup.mentionCount}
          {...(tab === "inbox" ? { countNoun: inboxNoun } : {})}
        />
      </View>
    </View>
  );
}

function YouIcon() {
  const { session } = useAppSession();
  return (
    <View style={styles.icon}>
      <Avatar name={session.account?.name ?? "?"} size={24} shape="circle" />
    </View>
  );
}

const homeIcon = ({ color }: { readonly color: ColorValue }) => (
  <TabIcon tab="home" glyph="⌂" color={color} />
);
const dmsIcon = ({ color }: { readonly color: ColorValue }) => (
  <TabIcon tab="dms" glyph="✉︎" color={color} />
);
const inboxIcon = ({ color }: { readonly color: ColorValue }) => (
  <TabIcon tab="inbox" glyph="◎" color={color} />
);
const youIcon = () => <YouIcon />;

/** The workspace shell: Home, DMs, Inbox and You. */
export default function WorkspaceTabs() {
  const { colors } = useTheme();
  const { workspace } = useWorkspace();
  const { inbox } = useInbox();
  const current = useCurrentWorkspace();
  const includeArchived = current !== undefined && !canBrowseChannels(current.role);
  const badges = tabBadges(
    sidebarInputOf(workspace),
    workspace.hiddenConversations,
    inbox.unreadCount,
    includeArchived,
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

const styles = StyleSheet.create({
  icon: { width: 32, height: 28, alignItems: "center", justifyContent: "center" },
  mark: { position: "absolute", top: -2, right: -8 },
});

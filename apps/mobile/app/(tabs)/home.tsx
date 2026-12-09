import { useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  defaultViewOptions,
  homeSections,
  rollupAccessibilityLabel,
  type SectionKey,
  type ViewOptions,
} from "../../src/lib/sidebarModel.ts";
import { useRowActions } from "../../src/screens/useRowActions.ts";
import { ViewOptionsSheet } from "../../src/screens/ViewOptionsSheet.tsx";
import { WorkspaceSwitcherSheet } from "../../src/screens/WorkspaceSwitcherSheet.tsx";
import { useAppSession, useWorkspace } from "../../src/state/AppSessionProvider.tsx";
import { sidebarInputOf } from "../../src/state/workspaceController.ts";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { AppText } from "../../src/ui/AppText.tsx";
import { Avatar } from "../../src/ui/Avatar.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { LiveBanner } from "../../src/ui/LiveBanner.tsx";
import { UnreadMarks } from "../../src/ui/Marks.tsx";
import { SegmentedControl } from "../../src/ui/SegmentedControl.tsx";
import { SidebarRowView } from "../../src/ui/SidebarRowView.tsx";

type HomeTab = "chats" | "threads";

/** Home: the workspace's Favorites, Channels and Direct messages. */
export default function Home() {
  const { session } = useAppSession();
  const { workspace, actions } = useWorkspace();
  const { colors, spacing } = useTheme();
  const rows = useRowActions();
  const [tab, setTab] = useState<HomeTab>("chats");
  const [view, setView] = useState<ViewOptions>(defaultViewOptions);
  const [switching, setSwitching] = useState(false);
  const [choosingView, setChoosingView] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const current =
    session.workspaces.status === "loaded"
      ? session.workspaces.workspaces.find(({ id }) => id === workspace.workspaceId)
      : undefined;
  const sections = homeSections(sidebarInputOf(workspace), view);

  const toggleSection = (key: SectionKey) => {
    const collapsed = new Set(view.collapsed);
    if (!collapsed.delete(key)) {
      collapsed.add(key);
    }
    setView({ ...view, collapsed });
  };

  const pullToRefresh = () => {
    setRefreshing(true);
    void actions.refresh().finally(() => setRefreshing(false));
  };

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { paddingHorizontal: spacing.lg, gap: spacing.md }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${current?.name ?? "Workspace"}, switch workspace or account`}
          onPress={() => setSwitching(true)}
          style={[styles.workspace, { gap: spacing.sm }]}
        >
          <Avatar name={current?.name ?? "?"} size={32} />
          <AppText variant="headline" numberOfLines={1} style={styles.shrink}>
            {current?.name ?? ""}
          </AppText>
          <AppText color="secondary">⌄</AppText>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="View options"
          onPress={() => setChoosingView(true)}
          hitSlop={12}
        >
          <AppText variant="headline" color="secondary">
            •••
          </AppText>
        </Pressable>
      </View>

      <View style={{ paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, gap: spacing.sm }}>
        <SegmentedControl
          accessibilityLabel="Home"
          value={tab}
          onChange={setTab}
          options={[
            { value: "chats", label: "Chats" },
            { value: "threads", label: "Threads" },
          ]}
        />
        <LiveBanner
          status={workspace.live.status}
          problem={workspace.problem}
          onRetry={actions.reconnect}
        />
        {rows.problem === null ? null : (
          <Banner
            tone="problem"
            message={rows.problem}
            actionLabel="Dismiss"
            onAction={rows.dismissProblem}
          />
        )}
      </View>

      {tab === "threads" ? (
        <View style={[styles.empty, { padding: spacing.xl, gap: spacing.sm }]}>
          <AppText variant="headline">Threads</AppText>
          <AppText color="secondary" align="center">
            Threads you start, reply to, or follow are not yet shown here.
          </AppText>
        </View>
      ) : (
        <ScrollView
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />}
          contentContainerStyle={{ paddingBottom: spacing.xl }}
        >
          {workspace.status === "loading" ? (
            <ActivityIndicator
              accessibilityLabel="Loading channels"
              color={colors.secondary}
              style={{ marginTop: spacing.xl }}
            />
          ) : null}
          {workspace.status === "ready" && sections.length === 0 ? (
            <View style={[styles.empty, { padding: spacing.xl }]}>
              <AppText color="secondary" align="center">
                {view.filter === "unreads" ? "You're all caught up." : "No channels yet."}
              </AppText>
            </View>
          ) : null}
          {sections.map((section) => (
            <View key={section.key} style={{ marginTop: spacing.md }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  section.collapsed
                    ? rollupAccessibilityLabel(section.title, section.rollup)
                    : section.title
                }
                accessibilityState={{ expanded: !section.collapsed }}
                onPress={() => toggleSection(section.key)}
                style={[
                  styles.sectionHeader,
                  { paddingHorizontal: spacing.lg, paddingVertical: spacing.xs, gap: spacing.xs },
                ]}
              >
                <AppText variant="caption" color="secondary">
                  {section.collapsed ? "›" : "⌄"}
                </AppText>
                <AppText
                  variant="caption"
                  color="secondary"
                  style={[styles.shrink, styles.sectionTitle]}
                >
                  {section.title}
                </AppText>
                {section.collapsed ? (
                  <UnreadMarks
                    unread={section.rollup.unread}
                    mentionCount={section.rollup.mentionCount}
                  />
                ) : null}
              </Pressable>
              {section.rows.map((row) => (
                <SidebarRowView
                  key={row.id}
                  row={row}
                  onPress={() => rows.open(row.id)}
                  onToggleFavorite={() => rows.toggleFavorite(row.id)}
                  {...(row.kind === "dm" || row.kind === "group"
                    ? { onHide: () => rows.hide(row.id) }
                    : {})}
                />
              ))}
            </View>
          ))}
        </ScrollView>
      )}

      <WorkspaceSwitcherSheet
        visible={switching}
        activeWorkspaceId={workspace.workspaceId}
        onClose={() => setSwitching(false)}
      />
      <ViewOptionsSheet
        visible={choosingView}
        filter={view.filter}
        sort={view.sort}
        onChangeFilter={(filter) => setView({ ...view, filter })}
        onChangeSort={(sort) => setView({ ...view, sort })}
        onClose={() => setChoosingView(false)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", minHeight: 52 },
  workspace: { flex: 1, flexDirection: "row", alignItems: "center" },
  shrink: { flexShrink: 1 },
  sectionHeader: { flexDirection: "row", alignItems: "center" },
  sectionTitle: { textTransform: "uppercase" },
  empty: { alignItems: "center", justifyContent: "center" },
});

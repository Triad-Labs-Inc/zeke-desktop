import { canBrowseChannels, canCreateChannels } from "@zeke/shared/workspacePermissions";
import { useRouter } from "expo-router";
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
import { useCurrentWorkspace, useWorkspace } from "../../src/state/AppSessionProvider.tsx";
import { useThreadsList } from "../../src/state/useChat.ts";
import { sidebarInputOf } from "../../src/state/workspaceController.ts";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../../src/theme/tokens.ts";
import { AppText } from "../../src/ui/AppText.tsx";
import { Avatar } from "../../src/ui/Avatar.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { Divider } from "../../src/ui/Divider.tsx";
import {
  ChevronDown,
  ChevronRight,
  Compass,
  Ellipsis,
  MessageSquareText,
  Plus,
} from "../../src/ui/icons.ts";
import { LiveBanner } from "../../src/ui/LiveBanner.tsx";
import { UnreadMarks } from "../../src/ui/Marks.tsx";
import { SearchButton } from "../../src/ui/SearchButton.tsx";
import { SidebarRowView } from "../../src/ui/SidebarRowView.tsx";

/** Home: Threads, then the workspace's Favorites, Channels and Direct messages. */
export default function Home() {
  const router = useRouter();
  const { workspace, actions } = useWorkspace();
  const { colors, radii, spacing } = useTheme();
  const rows = useRowActions();
  const [view, setView] = useState<ViewOptions>(defaultViewOptions);
  const [switching, setSwitching] = useState(false);
  const [choosingView, setChoosingView] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const current = useCurrentWorkspace();
  const mayBrowse = current !== undefined && canBrowseChannels(current.role);
  const mayCreate = current !== undefined && canCreateChannels(current.role);
  // Guests cannot open Browse channels, so their archived channels stay listed on Home.
  const includeArchived = current !== undefined && !mayBrowse;
  const sections = homeSections(sidebarInputOf(workspace), view, includeArchived);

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
      <View style={[styles.header, { paddingLeft: spacing.lg, paddingRight: spacing.sm }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${current?.name ?? "Workspace"}, switch workspace or account`}
          onPress={() => setSwitching(true)}
          style={styles.workspace}
        >
          <Avatar name={current?.name ?? "?"} tintKey={null} size={32} />
          <AppText variant="headline" numberOfLines={1} style={styles.shrink}>
            {current?.name ?? ""}
          </AppText>
          <View style={styles.workspaceChevron}>
            <ChevronDown size={14} color={colors.secondary} strokeWidth={iconStroke.chevron} />
          </View>
        </Pressable>
        <View style={styles.headerActions}>
          <SearchButton />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="View options"
            onPress={() => setChoosingView(true)}
            hitSlop={4}
            style={({ pressed }) => [
              styles.headerAction,
              { borderRadius: radii.lg, backgroundColor: pressed ? colors.hover : "transparent" },
            ]}
          >
            <Ellipsis size={20} color={colors.onSurface} strokeWidth={iconStroke.regular} />
          </Pressable>
        </View>
      </View>

      <ThreadsRow onPress={() => router.push("/threads")} />
      <Divider />

      <ScrollView
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />}
        contentContainerStyle={{ paddingBottom: spacing.xl }}
      >
        <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.sm, gap: spacing.sm }}>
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
        {sections.map((section, index) => (
          <View key={section.key} style={{ marginTop: index === 0 ? spacing.xs : spacing.sm }}>
            <View style={[styles.sectionHeader, { paddingRight: spacing.sm }]}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  section.collapsed
                    ? rollupAccessibilityLabel(section.title, section.rollup)
                    : section.title
                }
                accessibilityState={{ expanded: !section.collapsed }}
                onPress={() => toggleSection(section.key)}
                style={[styles.sectionToggle, { paddingLeft: spacing.lg, gap: 6 }]}
              >
                <View style={styles.sectionChevron}>
                  {section.collapsed ? (
                    <ChevronRight
                      size={12}
                      color={colors.secondary}
                      strokeWidth={iconStroke.smallChevron}
                    />
                  ) : (
                    <ChevronDown
                      size={12}
                      color={colors.secondary}
                      strokeWidth={iconStroke.smallChevron}
                    />
                  )}
                </View>
                <AppText color="secondary" numberOfLines={1} style={styles.sectionTitle}>
                  {section.title}
                </AppText>
                {section.collapsed ? (
                  <UnreadMarks
                    unread={section.rollup.unread}
                    mentionCount={section.rollup.mentionCount}
                  />
                ) : null}
              </Pressable>
              {section.key === "channels" && mayCreate ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Create channel"
                  onPress={() => router.push("/channels?create=1")}
                  hitSlop={8}
                  style={({ pressed }) => [
                    styles.sectionAction,
                    {
                      borderRadius: radii.md,
                      backgroundColor: pressed ? colors.hover : "transparent",
                    },
                  ]}
                >
                  <Plus size={16} color={colors.secondary} strokeWidth={iconStroke.regular} />
                </Pressable>
              ) : null}
            </View>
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
            {section.key === "channels" && !section.collapsed && mayBrowse ? (
              <BrowseChannelsButton onPress={() => router.push("/channels")} />
            ) : null}
          </View>
        ))}
      </ScrollView>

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

/** The pinned way into Threads, with the clay dot while a followed thread has news. */
function ThreadsRow({ onPress }: { readonly onPress: () => void }) {
  const { colors, radii, spacing } = useTheme();
  const { threads } = useThreadsList();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={threads.hasUnread ? "Threads, new replies" : "Threads"}
      onPress={onPress}
      style={({ pressed }) => [
        styles.threadsRow,
        {
          paddingHorizontal: spacing.lg,
          gap: spacing.md,
          backgroundColor: pressed ? colors.hover : colors.surfacePaper,
        },
      ]}
    >
      <View
        style={[
          styles.threadsTile,
          { borderRadius: radii.md, backgroundColor: colors.surfaceMuted },
        ]}
      >
        <MessageSquareText size={16} color={colors.onSurface} strokeWidth={iconStroke.regular} />
      </View>
      <AppText variant="callout" style={styles.fill}>
        Threads
      </AppText>
      <UnreadMarks unread={threads.hasUnread} mentionCount={0} />
      <View style={styles.trailingChevron}>
        <ChevronRight size={14} color={colors.secondary} strokeWidth={iconStroke.chevron} />
      </View>
    </Pressable>
  );
}

/** Under Channels: a bordered button, so it never reads as one more channel. */
function BrowseChannelsButton({ onPress }: { readonly onPress: () => void }) {
  const { colors, radii, spacing } = useTheme();
  return (
    <View
      style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.sm, paddingBottom: spacing.xs }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Browse channels"
        onPress={onPress}
        style={({ pressed }) => [
          styles.browse,
          {
            borderRadius: radii.lg,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.hover : colors.surfaceMuted,
            paddingHorizontal: spacing.md,
          },
        ]}
      >
        <Compass size={16} color={colors.secondary} strokeWidth={iconStroke.regular} />
        <AppText variant="callout" style={[styles.fill, styles.browseLabel]}>
          Browse channels
        </AppText>
        <ChevronRight size={14} color={colors.secondary} strokeWidth={iconStroke.chevron} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", height: 52 },
  workspace: { flex: 1, flexDirection: "row", alignItems: "center", gap: 10 },
  workspaceChevron: { width: 16, height: 22, alignItems: "center", justifyContent: "center" },
  shrink: { flexShrink: 1 },
  headerActions: { flexDirection: "row", alignItems: "center", gap: 2 },
  headerAction: { width: 36, height: 36, alignItems: "center", justifyContent: "center" },
  threadsRow: { flexDirection: "row", alignItems: "center", paddingVertical: 10 },
  threadsTile: { width: 32, height: 32, alignItems: "center", justifyContent: "center" },
  trailingChevron: { width: 16, height: 16, alignItems: "center", justifyContent: "center" },
  sectionHeader: { flexDirection: "row", alignItems: "center", height: 32 },
  sectionToggle: { flex: 1, flexDirection: "row", alignItems: "center", height: 32 },
  sectionChevron: { width: 16, height: 16, alignItems: "center", justifyContent: "center" },
  sectionTitle: {
    flexShrink: 1,
    fontSize: 11,
    lineHeight: 16,
    fontWeight: "600",
    letterSpacing: 0.66,
    textTransform: "uppercase",
  },
  sectionAction: { width: 28, height: 28, alignItems: "center", justifyContent: "center" },
  browse: {
    flexDirection: "row",
    alignItems: "center",
    height: 40,
    gap: 10,
    borderWidth: 1,
  },
  browseLabel: { fontSize: 14, lineHeight: 18 },
  empty: { alignItems: "center", justifyContent: "center" },
});

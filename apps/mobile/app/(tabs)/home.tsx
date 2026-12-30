import { canBrowseChannels, canCreateChannels } from "@zeke/shared/workspacePermissions";
import { useRouter } from "expo-router";
import { useMemo, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { othersOffline } from "../../src/lib/liveRoom.ts";
import {
  defaultViewOptions,
  createHomeSections,
  relativeTimeLabel,
  rollupAccessibilityLabel,
  type SectionKey,
  type SidebarSection,
  type ViewOptions,
} from "../../src/lib/sidebarModel.ts";
import { draftsButtonLabel } from "../../src/lib/draftsModel.ts";
import { savedButtonLabel } from "../../src/lib/savedItemsModel.ts";
import { useRowActions } from "../../src/screens/useRowActions.ts";
import { ViewOptionsSheet } from "../../src/screens/ViewOptionsSheet.tsx";
import { WorkspaceSwitcherSheet } from "../../src/screens/WorkspaceSwitcherSheet.tsx";
import {
  useCurrentWorkspace,
  useDraftsCount,
  useSavedInProgressCount,
  useSavedItemsActions,
  useThreadsListActions,
  useWorkspaceActions,
  useWorkspacePart,
} from "../../src/state/AppSessionProvider.tsx";
import { homePart } from "../../src/state/workspaceParts.ts";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../../src/theme/tokens.ts";
import { AppText } from "../../src/ui/AppText.tsx";
import { Avatar } from "../../src/ui/Avatar.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { Divider } from "../../src/ui/Divider.tsx";
import { dockClearance } from "../../src/ui/FloatingDock.tsx";
import {
  Bookmark,
  ChevronDown,
  ChevronRight,
  FilePen,
  ListFilter,
  Plus,
} from "../../src/ui/icons.ts";
import { LiveBanner } from "../../src/ui/LiveBanner.tsx";
import { UnreadMarks } from "../../src/ui/Marks.tsx";
import { RoundIconButton } from "../../src/ui/RoundIconButton.tsx";
import { ShortcutButton } from "../../src/ui/ShortcutButton.tsx";
import { SidebarRowView } from "../../src/ui/SidebarRowView.tsx";
import { useMinuteClock } from "../../src/ui/useMinuteClock.ts";
import { YouAvatarButton } from "../../src/ui/YouAvatarButton.tsx";

/**
 * Home: Drafts, while there are some, and Saved, each with its number, then Unread (whatever has
 * news, newest first, hidden conversations included), then the workspace's Favorites, Channels and Direct messages.
 * Threads, Spaces and Browse channels wait under the dock's More.
 */
export default function Home() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const workspace = useWorkspacePart(homePart);
  const actions = useWorkspaceActions();
  const { colors, spacing } = useTheme();
  const rows = useRowActions();
  const threadsActions = useThreadsListActions();
  const savedCount = useSavedInProgressCount();
  const savedActions = useSavedItemsActions();
  const draftsCount = useDraftsCount();
  const [view, setView] = useState<ViewOptions>(defaultViewOptions);
  const [switching, setSwitching] = useState(false);
  const [choosingView, setChoosingView] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [sectionsOf] = useState(createHomeSections);
  const now = useMinuteClock();

  const current = useCurrentWorkspace();
  const mayBrowse = current !== undefined && canBrowseChannels(current.role);
  const mayCreate = current !== undefined && canCreateChannels(current.role);
  // Guests cannot open Browse channels, so their archived channels stay listed on Home.
  const includeArchived = current !== undefined && !mayBrowse;
  const missingAreOffline = othersOffline(workspace, current?.role ?? null);
  const sections = useMemo(
    () =>
      sectionsOf(
        {
          viewerId: workspace.accountId ?? "",
          channels: workspace.channels,
          conversations: workspace.conversations,
          hiddenConversations: workspace.hiddenConversations,
          readState: workspace.readState,
          presence: workspace.presence,
          othersOffline: missingAreOffline,
          notify: workspace.notify,
        },
        view,
        includeArchived,
      ),
    [
      sectionsOf,
      workspace.accountId,
      workspace.channels,
      workspace.conversations,
      workspace.hiddenConversations,
      workspace.readState,
      workspace.presence,
      missingAreOffline,
      workspace.notify,
      view,
      includeArchived,
    ],
  );
  const hiddenIds = useMemo(
    () => new Set(workspace.hiddenConversations.map(({ id }) => id)),
    [workspace.hiddenConversations],
  );

  const toggleSection = (key: SectionKey) => {
    const collapsed = new Set(view.collapsed);
    if (!collapsed.delete(key)) {
      collapsed.add(key);
    }
    setView({ ...view, collapsed });
  };

  const pullToRefresh = () => {
    setRefreshing(true);
    void Promise.all([actions.refresh(), threadsActions.refresh(), savedActions.refresh()]).finally(
      () => setRefreshing(false),
    );
  };

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { paddingHorizontal: spacing.gutter }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${current?.name ?? "Workspace"}, switch workspace or account`}
          onPress={() => setSwitching(true)}
          style={({ pressed }) => [styles.workspace, { opacity: pressed ? 0.7 : 1 }]}
        >
          <Avatar name={current?.name ?? "?"} tintKey={null} size={34} shape="circle" />
          <AppText variant="headline" numberOfLines={1} style={styles.shrink}>
            {current?.name ?? ""}
          </AppText>
          <View style={styles.chevronSlot}>
            <ChevronDown size={14} color={colors.secondary} strokeWidth={iconStroke.chevron} />
          </View>
        </Pressable>
        <View style={[styles.headerActions, { gap: spacing.sm }]}>
          <RoundIconButton
            accessibilityLabel="View options"
            accessibilityHint="Show every row or only unread ones, and how channels are sorted"
            selected={view.filter === "unreads"}
            onPress={() => setChoosingView(true)}
          >
            <ListFilter size={18} color={colors.onSurface} strokeWidth={iconStroke.regular} />
          </RoundIconButton>
          <YouAvatarButton />
        </View>
      </View>

      <View style={{ paddingHorizontal: spacing.gutter, gap: spacing.sm }}>
        <LiveBanner
          status={workspace.liveStatus}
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

      <ScrollView
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />}
        contentContainerStyle={{ paddingBottom: dockClearance(insets.bottom, true) }}
      >
        <View style={[styles.shortcuts, { paddingHorizontal: spacing.gutter }]}>
          {draftsCount === 0 ? null : (
            <ShortcutButton
              Glyph={FilePen}
              label="Drafts"
              count={draftsCount}
              accessibilityLabel={draftsButtonLabel(draftsCount)}
              accessibilityHint="Messages you wrote and didn't send"
              onPress={() => router.push("/drafts")}
            />
          )}
          <ShortcutButton
            Glyph={Bookmark}
            label="Saved"
            count={savedCount}
            accessibilityLabel={savedButtonLabel(savedCount)}
            accessibilityHint="Messages you saved, and their reminders"
            onPress={() => router.push("/later")}
          />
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
          <View key={section.key}>
            {index === 0 ? null : <Divider />}
            <View style={styles.section}>
              <SectionHeader
                section={section}
                onToggle={() => toggleSection(section.key)}
                {...(section.key === "channels" && mayCreate
                  ? { onCreate: () => router.push("/channels?create=1") }
                  : {})}
              />
              {section.rows.map((row) => (
                <SidebarRowView
                  key={row.id}
                  row={row}
                  variant={section.key === "unread" ? "unread" : "compact"}
                  timeLabel={
                    row.activityAt === null ? null : relativeTimeLabel(row.activityAt, now)
                  }
                  canHide={(row.kind === "dm" || row.kind === "group") && !hiddenIds.has(row.id)}
                  onOpen={rows.open}
                  onHide={rows.hide}
                  onToggleFavorite={rows.toggleFavorite}
                />
              ))}
            </View>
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

/**
 * A section's heading, which folds it away. Unread leads with the ink dot
 * and counts its rows; Channels offers Create channel.
 */
function SectionHeader({
  section,
  onToggle,
  onCreate,
}: {
  readonly section: SidebarSection;
  readonly onToggle: () => void;
  readonly onCreate?: () => void;
}) {
  const { colors, spacing } = useTheme();
  const unread = section.key === "unread";
  return (
    <View style={[styles.sectionHeader, { paddingHorizontal: spacing.gutter }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          section.collapsed
            ? rollupAccessibilityLabel(section.title, section.rollup)
            : section.title
        }
        accessibilityState={{ expanded: !section.collapsed }}
        onPress={onToggle}
        hitSlop={6}
        style={[styles.sectionToggle, { gap: spacing.sm }]}
      >
        {unread ? <View style={[styles.unreadDot, { backgroundColor: colors.badge }]} /> : null}
        <AppText variant="label" color="secondary" numberOfLines={1} style={styles.sectionTitle}>
          {section.title}
        </AppText>
        <View style={styles.chevronSlot}>
          {section.collapsed ? (
            <ChevronRight
              size={12}
              color={colors.secondary}
              strokeWidth={iconStroke.smallChevron}
            />
          ) : (
            <ChevronDown size={12} color={colors.secondary} strokeWidth={iconStroke.smallChevron} />
          )}
        </View>
        {section.collapsed && !unread ? (
          <UnreadMarks unread={section.rollup.unread} mentionCount={section.rollup.mentionCount} />
        ) : null}
      </Pressable>
      {unread ? (
        <AppText variant="caption" color="secondary">
          {`${section.count} active`}
        </AppText>
      ) : null}
      {onCreate === undefined ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Create channel"
          onPress={onCreate}
          hitSlop={8}
          style={({ pressed }) => [
            styles.sectionAction,
            { backgroundColor: pressed ? colors.hover : "transparent" },
          ]}
        >
          <Plus size={16} color={colors.secondary} strokeWidth={iconStroke.regular} />
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", minHeight: 60, gap: 12 },
  workspace: { flex: 1, flexDirection: "row", alignItems: "center", gap: 10 },
  chevronSlot: { width: 16, height: 16, alignItems: "center", justifyContent: "center" },
  shrink: { flexShrink: 1 },
  headerActions: { flexDirection: "row", alignItems: "center" },
  shortcuts: { flexDirection: "row", flexWrap: "wrap", gap: 10, paddingTop: 2 },
  section: { paddingVertical: 18 },
  sectionHeader: { flexDirection: "row", alignItems: "center", minHeight: 28, gap: 8 },
  sectionToggle: { flex: 1, flexDirection: "row", alignItems: "center", minHeight: 28 },
  sectionTitle: { flexShrink: 1, textTransform: "uppercase" },
  unreadDot: { width: 7, height: 7, borderRadius: 3.5 },
  sectionAction: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  empty: { alignItems: "center", justifyContent: "center" },
});

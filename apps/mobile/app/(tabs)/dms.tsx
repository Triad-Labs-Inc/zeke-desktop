import { useMemo, useState } from "react";
import { FlatList, RefreshControl, StyleSheet, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { othersOffline } from "../../src/lib/liveRoom.ts";
import { createDmRows, relativeTimeLabel } from "../../src/lib/sidebarModel.ts";
import { useRowActions } from "../../src/screens/useRowActions.ts";
import {
  useWorkspaceActions,
  useWorkspacePart,
  useWorkspaceRole,
} from "../../src/state/AppSessionProvider.tsx";
import { dmsPart } from "../../src/state/workspaceParts.ts";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../../src/theme/tokens.ts";
import { AppText } from "../../src/ui/AppText.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { dockClearance } from "../../src/ui/FloatingDock.tsx";
import { ListFilter } from "../../src/ui/icons.ts";
import { RoundIconButton } from "../../src/ui/RoundIconButton.tsx";
import { SidebarRowView } from "../../src/ui/SidebarRowView.tsx";
import { useMinuteClock } from "../../src/ui/useMinuteClock.ts";
import { YouAvatarButton } from "../../src/ui/YouAvatarButton.tsx";

/**
 * Every conversation, newest first, with its last entry; hidden ones too.
 * The filter keeps only those with news; Compose above Search starts one.
 */
export default function DirectMessages() {
  const workspace = useWorkspacePart(dmsPart);
  const actions = useWorkspaceActions();
  const { colors, spacing } = useTheme();
  const insets = useSafeAreaInsets();
  const rows = useRowActions();
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const role = useWorkspaceRole();
  const missingAreOffline = othersOffline(workspace, role);
  const [rowsOf] = useState(createDmRows);
  const conversations = useMemo(
    () =>
      rowsOf(
        {
          viewerId: workspace.accountId ?? "",
          readState: workspace.readState,
          presence: workspace.presence,
          othersOffline: missingAreOffline,
          notify: workspace.notify,
        },
        [...workspace.conversations, ...workspace.hiddenConversations],
      ),
    [
      rowsOf,
      workspace.accountId,
      workspace.conversations,
      workspace.hiddenConversations,
      workspace.readState,
      workspace.presence,
      missingAreOffline,
      workspace.notify,
    ],
  );
  const shown = useMemo(
    () =>
      unreadOnly
        ? conversations.filter(({ unread, mentionCount }) => unread || mentionCount > 0)
        : conversations,
    [conversations, unreadOnly],
  );
  const hiddenIds = useMemo(
    () => new Set(workspace.hiddenConversations.map(({ id }) => id)),
    [workspace.hiddenConversations],
  );
  const now = useMinuteClock();

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { paddingHorizontal: spacing.gutter, gap: spacing.sm }]}>
        <AppText variant="display" accessibilityRole="header" style={[styles.fill, styles.title]}>
          DMs
        </AppText>
        <RoundIconButton
          accessibilityLabel="Unread only"
          accessibilityHint="Shows only conversations with something new"
          selected={unreadOnly}
          onPress={() => setUnreadOnly((on) => !on)}
        >
          <ListFilter size={18} color={colors.onSurface} strokeWidth={iconStroke.regular} />
        </RoundIconButton>
        <YouAvatarButton />
      </View>
      {rows.problem === null ? null : (
        <View style={{ paddingHorizontal: spacing.gutter, paddingBottom: spacing.sm }}>
          <Banner
            tone="problem"
            message={rows.problem}
            actionLabel="Dismiss"
            onAction={rows.dismissProblem}
          />
        </View>
      )}
      <FlatList
        data={shown}
        keyExtractor={(row) => row.id}
        contentContainerStyle={{
          paddingTop: spacing.xs,
          paddingBottom: dockClearance(insets.bottom, true),
        }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void actions.refresh().finally(() => setRefreshing(false));
            }}
          />
        }
        ListEmptyComponent={
          workspace.status === "ready" ? (
            <View style={[styles.empty, { padding: spacing.xl, gap: spacing.sm }]}>
              <AppText variant="headline">
                {unreadOnly ? "You're all caught up" : "No conversations yet"}
              </AppText>
              <AppText color="secondary" align="center">
                {unreadOnly
                  ? "Conversations with something new show here."
                  : "Start one with New message."}
              </AppText>
            </View>
          ) : undefined
        }
        renderItem={({ item }) => (
          <SidebarRowView
            row={item}
            variant="dm"
            timeLabel={item.activityAt === null ? null : relativeTimeLabel(item.activityAt, now)}
            canHide={item.kind !== "notes" && !hiddenIds.has(item.id)}
            onOpen={rows.open}
            onHide={rows.hide}
            onToggleFavorite={rows.toggleFavorite}
          />
        )}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", minHeight: 60 },
  title: { fontSize: 26, lineHeight: 32 },
  empty: { alignItems: "center" },
});

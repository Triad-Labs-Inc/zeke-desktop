import { useEffect, useState } from "react";
import { FlatList, Pressable, RefreshControl, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { dmRows, relativeTimeLabel } from "../../src/lib/sidebarModel.ts";
import { NewMessageSheet } from "../../src/screens/NewMessageSheet.tsx";
import { useRowActions } from "../../src/screens/useRowActions.ts";
import { useWorkspace } from "../../src/state/AppSessionProvider.tsx";
import { sidebarInputOf } from "../../src/state/workspaceController.ts";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { AppText } from "../../src/ui/AppText.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { SidebarRowView } from "../../src/ui/SidebarRowView.tsx";

/** The time now, moved on every minute, for the rows' relative times. */
const useMinuteClock = () => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
};

/** Every conversation, newest first, with its last entry; hidden ones too. */
export default function DirectMessages() {
  const { workspace, actions } = useWorkspace();
  const { colors, radii, spacing } = useTheme();
  const rows = useRowActions();
  const [composing, setComposing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const conversations = dmRows(sidebarInputOf(workspace), [
    ...workspace.conversations,
    ...workspace.hiddenConversations,
  ]);
  const hiddenIds = new Set(workspace.hiddenConversations.map(({ id }) => id));
  const now = useMinuteClock();

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { paddingHorizontal: spacing.lg }]}>
        <AppText variant="title" style={styles.fill}>
          Direct messages
        </AppText>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="New message"
          onPress={() => setComposing(true)}
          style={({ pressed }) => [
            styles.compose,
            {
              borderRadius: radii.md,
              backgroundColor: pressed ? colors.hover : colors.surface,
              borderColor: colors.border,
              paddingHorizontal: spacing.md,
            },
          ]}
        >
          <AppText variant="footnote">New message</AppText>
        </Pressable>
      </View>
      {rows.problem === null ? null : (
        <View style={{ paddingHorizontal: spacing.lg, paddingBottom: spacing.sm }}>
          <Banner
            tone="problem"
            message={rows.problem}
            actionLabel="Dismiss"
            onAction={rows.dismissProblem}
          />
        </View>
      )}
      <FlatList
        data={conversations}
        keyExtractor={(row) => row.id}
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
              <AppText variant="headline">No conversations yet</AppText>
              <AppText color="secondary" align="center">
                Start one with New message.
              </AppText>
            </View>
          ) : undefined
        }
        renderItem={({ item }) => (
          <SidebarRowView
            row={item}
            timeLabel={item.activityAt === null ? null : relativeTimeLabel(item.activityAt, now)}
            onPress={() => rows.open(item.id)}
            onToggleFavorite={() => rows.toggleFavorite(item.id)}
            {...(item.kind === "notes" || hiddenIds.has(item.id)
              ? {}
              : { onHide: () => rows.hide(item.id) })}
          />
        )}
      />
      <NewMessageSheet
        visible={composing}
        onClose={() => setComposing(false)}
        onOpened={rows.open}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", minHeight: 52 },
  compose: { minHeight: 32, justifyContent: "center", borderWidth: StyleSheet.hairlineWidth * 2 },
  empty: { alignItems: "center" },
});

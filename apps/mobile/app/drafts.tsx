import { useRouter } from "expo-router";
import { useMemo, useState, useSyncExternalStore } from "react";
import { FlatList, Pressable, RefreshControl, StyleSheet, View } from "react-native";
import ReanimatedSwipeable from "react-native-gesture-handler/ReanimatedSwipeable";
import { SafeAreaView } from "react-native-safe-area-context";
import { draftRowOf, type DraftRowView, sendableDrafts } from "../src/lib/draftsModel.ts";
import { useChatServices, useDrafts, useWorkspace } from "../src/state/AppSessionProvider.tsx";
import { uploadsIn } from "../src/state/uploadController.ts";
import { sidebarInputOf } from "../src/state/workspaceController.ts";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { AppText } from "../src/ui/AppText.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { RowAvatar } from "../src/ui/RowAvatar.tsx";
import { ScreenHeader } from "../src/ui/ScreenHeader.tsx";
import { useMinuteClock } from "../src/ui/useMinuteClock.ts";

/**
 * Drafts: what the person wrote and did not send, newest first. A row says
 * where, when and the words; a tap opens that chat or thread with them in
 * the box, and a swipe left shows Delete. Only Home opens it.
 */
export default function DraftsScreen() {
  const router = useRouter();
  const { colors, spacing } = useTheme();
  const { workspace } = useWorkspace();
  const { drafts, actions } = useDrafts();
  const { uploads } = useChatServices();
  const attached = useSyncExternalStore(uploads.subscribe, uploads.getSnapshot);
  const now = useMinuteClock();
  const [refreshing, setRefreshing] = useState(false);
  const places = useMemo(() => sidebarInputOf(workspace), [workspace]);
  const listed = useMemo(() => sendableDrafts(drafts.drafts, places), [drafts.drafts, places]);

  const pullToRefresh = () => {
    setRefreshing(true);
    void actions.refresh().finally(() => setRefreshing(false));
  };

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <ScreenHeader title="Drafts" variant="shell" />
      {drafts.problem === null ? null : (
        <View style={{ paddingHorizontal: spacing.gutter, paddingBottom: spacing.sm }}>
          <Banner tone="info" message={drafts.problem} />
        </View>
      )}
      <FlatList
        data={listed}
        keyExtractor={(draft) => `${draft.channelId} ${draft.parentMessageId ?? ""}`}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />}
        contentContainerStyle={{ paddingBottom: spacing.xl }}
        renderItem={({ item, index }) => {
          const row = draftRowOf(item, places, {
            now,
            fileCount: uploadsIn(attached, item).length,
          });
          return row === undefined ? null : (
            <DraftRow
              row={row}
              isFirst={index === 0}
              onOpen={() => {
                const channel = `/channel/${encodeURIComponent(item.channelId)}`;
                router.push(
                  item.parentMessageId === null
                    ? channel
                    : `${channel}/thread/${encodeURIComponent(item.parentMessageId)}`,
                );
              }}
              onDelete={() => actions.remove(item)}
            />
          );
        }}
        ListEmptyComponent={
          <View style={[styles.center, { padding: spacing.xl, gap: spacing.sm }]}>
            <AppText variant="headline" align="center">
              No drafts
            </AppText>
            <AppText color="secondary" align="center">
              What you write and don’t send waits here.
            </AppText>
          </View>
        }
      />
    </SafeAreaView>
  );
}

function DraftRow({
  row,
  isFirst,
  onOpen,
  onDelete,
}: {
  readonly row: DraftRowView;
  readonly isFirst: boolean;
  readonly onOpen: () => void;
  readonly onDelete: () => void;
}) {
  const { colors, spacing } = useTheme();
  return (
    <ReanimatedSwipeable
      friction={2}
      rightThreshold={48}
      renderRightActions={() => (
        // A screen reader has it among the row's own actions.
        <Pressable
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          onPress={onDelete}
          style={[
            styles.swiped,
            { backgroundColor: colors.removed, paddingHorizontal: spacing.xl },
          ]}
        >
          <AppText variant="callout" style={{ color: colors.primaryForeground }}>
            Delete
          </AppText>
        </Pressable>
      )}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={row.accessibilityLabel}
        accessibilityHint="Opens the chat with these words in the box"
        accessibilityActions={[{ name: "delete", label: "Delete" }]}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === "delete") {
            onDelete();
          }
        }}
        onPress={onOpen}
        style={({ pressed }) => [
          styles.row,
          isFirst && styles.first,
          {
            paddingHorizontal: spacing.gutter,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.hover : colors.surfacePaper,
          },
        ]}
      >
        <RowAvatar
          kind={row.kind}
          isPrivate={row.isPrivate}
          people={row.avatarPeople}
          totalOthers={row.groupMemberCount}
          size={38}
          emphasized
          tile
        />
        <View style={styles.words}>
          <View style={styles.heading}>
            <AppText numberOfLines={1} style={styles.title}>
              {row.title}
            </AppText>
            {row.note === null ? null : (
              <AppText variant="footnote" color="secondary">
                {row.note}
              </AppText>
            )}
            <AppText variant="caption" color="secondary" style={styles.time}>
              {row.time}
            </AppText>
          </View>
          <AppText variant="callout" color="secondary" numberOfLines={3} style={styles.text}>
            {row.words}
          </AppText>
          {row.files === null ? null : (
            <AppText variant="caption" color="secondary">
              {row.files}
            </AppText>
          )}
        </View>
      </Pressable>
    </ReanimatedSwipeable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { alignItems: "center", justifyContent: "center" },
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 14,
    paddingVertical: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  first: { borderTopWidth: StyleSheet.hairlineWidth },
  words: { flex: 1, gap: 3 },
  heading: { flexDirection: "row", alignItems: "baseline", gap: 6 },
  title: { flexShrink: 1, fontWeight: "600" },
  time: { marginLeft: "auto" },
  text: { fontWeight: "400", lineHeight: 21 },
  swiped: { justifyContent: "center", alignItems: "center" },
});

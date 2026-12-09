import { canBrowseChannels, canCreateChannels } from "@zeke/shared/workspacePermissions";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  type BrowseTab,
  browseChannelsOf,
  browseNeedle,
  browseRowDetail,
  browseRowsOf,
  browseTabCounts,
  browseTabs,
  browseTabTitles,
  emptyBrowseLines,
  isArchivedChannel,
  isInChannel,
} from "../src/lib/channelManagementModel.ts";
import type { Channel } from "../src/lib/wire.ts";
import { CreateChannelSheet } from "../src/screens/CreateChannelSheet.tsx";
import { useCurrentWorkspace, useWorkspace } from "../src/state/AppSessionProvider.tsx";
import { useChannelsBrowse } from "../src/state/useManagement.ts";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { AppText } from "../src/ui/AppText.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Chip } from "../src/ui/Chip.tsx";
import { RowAvatar } from "../src/ui/RowAvatar.tsx";
import { ScreenHeader } from "../src/ui/ScreenHeader.tsx";
import { SearchField } from "../src/ui/SearchField.tsx";
import { SmallButton } from "../src/ui/SmallButton.tsx";

/**
 * Browse channels: the workspace's public channels and the person's own,
 * under All, Joined, Not joined and Archived, narrowed at once by the
 * search (names and descriptions). Tapping a row opens the channel, read
 * only until joined; Join joins in place. "Create" opens Create channel,
 * as Home's `+` does (`?create=1`). Never for a guest, whom the server
 * refuses. Another workspace or account starts the screen over, so a
 * search or a problem typed or shown in one never shows in the other.
 */
export default function ChannelsScreen() {
  const params = useLocalSearchParams<{ create?: string }>();
  const { workspace } = useWorkspace();
  return (
    <ChannelsBrowser
      key={`${workspace.accountId ?? ""}:${workspace.workspaceId ?? ""}`}
      createOnOpen={params.create === "1"}
    />
  );
}

function ChannelsBrowser({ createOnOpen }: { readonly createOnOpen: boolean }) {
  const router = useRouter();
  const { colors, spacing } = useTheme();
  const { workspace } = useWorkspace();
  const current = useCurrentWorkspace();
  const { browse, actions } = useChannelsBrowse();
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<BrowseTab>("all");
  const [creating, setCreating] = useState(createOnOpen);
  const [problem, setProblem] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const role = current?.role ?? null;
  const mayBrowse = role !== null && canBrowseChannels(role);
  const mayCreate = role !== null && canCreateChannels(role);

  const all = browseChannelsOf(
    browse.publicChannels,
    workspace.channels,
    workspace.status === "ready",
  );
  const needle = browseNeedle(query);
  const counts = browseTabCounts(all, needle);
  const rows = browseRowsOf(all, tab, needle);
  const loading = browse.status === "loading" && browse.publicChannels.length === 0;

  const open = (channel: Channel) => router.push(`/channel/${encodeURIComponent(channel.id)}`);

  const join = (channel: Channel) => {
    void actions.join(channel.id).then((result) => setProblem(result.ok ? null : result.problem));
  };

  const pullToRefresh = () => {
    setRefreshing(true);
    void actions.reload().finally(() => setRefreshing(false));
  };

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <ScreenHeader
        title="Browse channels"
        trailing={
          mayCreate ? <SmallButton label="Create" onPress={() => setCreating(true)} /> : undefined
        }
      />
      {!mayBrowse ? (
        <View style={[styles.center, { padding: spacing.xl }]}>
          <AppText color="secondary" align="center">
            {role === null
              ? "Loading your workspace…"
              : "Guests see only the channels they were added to."}
          </AppText>
        </View>
      ) : (
        <>
          <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.md, gap: spacing.sm }}>
            <SearchField label="Search channels" value={query} onChange={setQuery} />
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ gap: spacing.sm }}
            >
              {browseTabs.map((value) => (
                <Chip
                  key={value}
                  label={
                    loading ? browseTabTitles[value] : `${browseTabTitles[value]} ${counts[value]}`
                  }
                  accessibilityLabel={
                    loading
                      ? browseTabTitles[value]
                      : `${browseTabTitles[value]}, ${counts[value]} channels`
                  }
                  selected={tab === value}
                  onPress={() => setTab(value)}
                />
              ))}
            </ScrollView>
            {browse.problem === null ? null : (
              <Banner
                tone="offline"
                message={browse.problem}
                actionLabel="Try again"
                onAction={() => {
                  void actions.reload();
                }}
              />
            )}
            {problem === null ? null : (
              <Banner
                tone="problem"
                message={problem}
                actionLabel="Dismiss"
                onAction={() => setProblem(null)}
              />
            )}
          </View>
          <FlatList
            data={rows}
            keyExtractor={(channel) => channel.id}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />}
            contentContainerStyle={{ paddingVertical: spacing.sm, paddingBottom: spacing.xl }}
            ListEmptyComponent={
              loading ? (
                <ActivityIndicator
                  accessibilityLabel="Loading channels"
                  color={colors.secondary}
                  style={{ marginTop: spacing.xl }}
                />
              ) : (
                <AppText color="secondary" align="center" style={{ padding: spacing.xl }}>
                  {needle === "" ? emptyBrowseLines[tab] : `No channels match "${query.trim()}".`}
                </AppText>
              )
            }
            renderItem={({ item: channel }) => {
              const joinable =
                !isInChannel(channel) &&
                !isArchivedChannel(channel) &&
                channel.visibility === "public";
              return (
                <View style={[styles.row, { paddingHorizontal: spacing.lg, gap: spacing.md }]}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`#${channel.name}, ${browseRowDetail(channel)}`}
                    accessibilityHint={
                      isInChannel(channel) ? "Opens the channel" : "Opens the channel to read"
                    }
                    onPress={() => open(channel)}
                    style={({ pressed }) => [
                      styles.rowMain,
                      { paddingVertical: spacing.md, gap: spacing.md },
                      pressed && { opacity: 0.6 },
                    ]}
                  >
                    <RowAvatar
                      kind="channel"
                      isPrivate={channel.visibility === "private"}
                      names={[channel.name]}
                      size={32}
                    />
                    <View style={styles.fill}>
                      <AppText variant="headline" numberOfLines={1}>
                        {`#${channel.name}`}
                      </AppText>
                      <AppText variant="footnote" color="secondary" numberOfLines={1}>
                        {browseRowDetail(channel)}
                      </AppText>
                      {channel.description === undefined || channel.description === null ? null : (
                        <AppText variant="footnote" color="secondary" numberOfLines={2}>
                          {channel.description}
                        </AppText>
                      )}
                    </View>
                  </Pressable>
                  {joinable ? (
                    <SmallButton
                      label="Join"
                      accessibilityLabel={`Join #${channel.name}`}
                      busy={browse.joiningId === channel.id}
                      disabled={browse.joiningId !== null}
                      onPress={() => join(channel)}
                    />
                  ) : null}
                </View>
              );
            }}
          />
        </>
      )}
      <CreateChannelSheet
        visible={creating && mayCreate}
        workspaceName={current?.name ?? "this workspace"}
        busy={browse.creating}
        onCreate={actions.create}
        onCreated={(channel) => {
          setCreating(false);
          router.replace(`/channel/${encodeURIComponent(channel.id)}`);
        }}
        onClose={() => setCreating(false)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  row: { flexDirection: "row", alignItems: "center" },
  rowMain: { flex: 1, flexDirection: "row", alignItems: "center" },
});

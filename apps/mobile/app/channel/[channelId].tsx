import { useLocalSearchParams, useRouter } from "expo-router";
import { Pressable, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { channelRow, conversationRow } from "../../src/lib/sidebarModel.ts";
import { useWorkspace } from "../../src/state/AppSessionProvider.tsx";
import { sidebarInputOf } from "../../src/state/workspaceController.ts";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { AppText } from "../../src/ui/AppText.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { QuietLabel } from "../../src/ui/Marks.tsx";
import { RowAvatar } from "../../src/ui/RowAvatar.tsx";

/** A channel or conversation: its header and star; its messages open here. */
export default function ChannelScreen() {
  const { channelId } = useLocalSearchParams<{ channelId: string }>();
  const router = useRouter();
  const { workspace, actions } = useWorkspace();
  const { colors, spacing } = useTheme();
  const input = sidebarInputOf(workspace);
  const channel = workspace.channels.find(({ id }) => id === channelId);
  const conversation = [...workspace.conversations, ...workspace.hiddenConversations].find(
    ({ id }) => id === channelId,
  );
  const row =
    channel !== undefined
      ? channelRow(channel, input)
      : conversation !== undefined
        ? conversationRow(conversation, input)
        : undefined;
  const description = channel?.description ?? null;

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View
        style={[
          styles.header,
          { paddingHorizontal: spacing.lg, gap: spacing.md, borderBottomColor: colors.border },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          onPress={() => router.back()}
          hitSlop={12}
        >
          <AppText variant="title" color="secondary">
            ‹
          </AppText>
        </Pressable>
        {row === undefined ? (
          <View style={styles.fill} />
        ) : (
          <>
            <RowAvatar
              kind={row.kind}
              isPrivate={row.isPrivate}
              names={row.avatarNames}
              size={28}
            />
            <View style={[styles.title, { gap: spacing.xs }]}>
              <AppText variant="headline" numberOfLines={1} style={styles.shrink}>
                {row.title}
              </AppText>
              {row.slack ? (
                <QuietLabel label="Slack" accessibilityLabel="Synced with Slack" />
              ) : null}
              {row.external ? (
                <QuietLabel label="EXT" accessibilityLabel="Shared with another company" />
              ) : null}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={row.isFavorite ? "Remove from Favorites" : "Add to Favorites"}
              accessibilityState={{ selected: row.isFavorite }}
              onPress={() => {
                void actions.toggleFavorite(row.id);
              }}
              hitSlop={12}
            >
              <AppText variant="headline" color={row.isFavorite ? "tertiary" : "secondary"}>
                {row.isFavorite ? "★" : "☆"}
              </AppText>
            </Pressable>
          </>
        )}
      </View>
      <View style={[styles.body, { padding: spacing.xl, gap: spacing.sm }]}>
        {row === undefined ? (
          <Banner tone="offline" message="This conversation isn't on this phone yet." />
        ) : (
          <>
            {row.company === null ? null : (
              <AppText variant="footnote" color="secondary">
                {row.company}
              </AppText>
            )}
            {description === null ? null : (
              <AppText color="secondary" align="center">
                {description}
              </AppText>
            )}
          </>
        )}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 52,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { flex: 1, flexDirection: "row", alignItems: "center" },
  shrink: { flexShrink: 1 },
  body: { flex: 1, alignItems: "center", justifyContent: "center" },
});

import { useNavigation, useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { checkPickedFiles, extensionBadge, fileSizeLabel } from "../src/lib/fileModel.ts";
import { isShareDismissAction, shareDestinationSections } from "../src/lib/shareModel.ts";
import type { SidebarRow } from "../src/lib/sidebarModel.ts";
import { WorkspaceSwitcherSheet } from "../src/screens/WorkspaceSwitcherSheet.tsx";
import {
  useAppSession,
  useCurrentWorkspace,
  useWorkspace,
} from "../src/state/AppSessionProvider.tsx";
import { useShareState } from "../src/state/ShareIntentProvider.tsx";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../src/theme/tokens.ts";
import { AppText } from "../src/ui/AppText.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Button } from "../src/ui/Button.tsx";
import { Card } from "../src/ui/Card.tsx";
import { ChevronDown, ChevronRight, Link, Search, X } from "../src/ui/icons.ts";
import { QuietLabel } from "../src/ui/Marks.tsx";
import { RowAvatar } from "../src/ui/RowAvatar.tsx";

/**
 * "Share to": shown when another app shares text, links, photos, videos, or
 * files to Zeke. Picking a channel or DM opens it with the shared text and
 * files already staged in its message box (Option A).
 */
export default function ShareScreen() {
  const router = useRouter();
  const navigation = useNavigation<{
    readonly addListener: (
      type: "beforeRemove",
      callback: (event: { readonly data: { readonly action: { readonly type: string } } }) => void,
    ) => () => void;
  }>();
  const { colors, radii, spacing, typography } = useTheme();
  const { session } = useAppSession();
  const { workspace } = useWorkspace();
  const currentWorkspace = useCurrentWorkspace();
  const { share, actions: shareActions } = useShareState();
  const [query, setQuery] = useState("");
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false);

  const incoming = share.incoming;
  const accountId = session.account?.id ?? null;
  const workspaceId = workspace.workspaceId;
  const workspaceCount =
    session.workspaces.status === "loaded" ? session.workspaces.workspaces.length : 0;
  const canSwitchWorkspace = workspaceCount > 1 || session.accounts.length > 1;

  // Treat Android Back and iOS swipe-back as cancellation so `ShareRouter` does
  // not immediately push `/share` again. Programmatic `REPLACE` redirects (such
  // as `RouteGuard` sending a signed-out user to `/sign-in`) keep the share.
  useEffect(() => {
    return navigation.addListener("beforeRemove", (event) => {
      if (
        isShareDismissAction(event.data.action.type) &&
        shareActions.getSnapshot().incoming !== null
      ) {
        shareActions.cancel();
      }
    });
  }, [navigation, shareActions]);

  // Leave calmly if nothing is waiting to be shared (e.g. cold route or after cancel).
  useEffect(() => {
    if (incoming !== null) {
      return undefined;
    }
    const timer = setTimeout(() => {
      if (shareActions.getSnapshot().incoming === null) {
        if (router.canGoBack()) {
          router.back();
        } else {
          router.replace("/home");
        }
      }
    }, 1500);
    return () => clearTimeout(timer);
  }, [incoming, shareActions, router]);

  const fileCheck = useMemo(
    () => (incoming === null ? null : checkPickedFiles(incoming.files, 0)),
    [incoming],
  );

  const sections = useMemo(() => {
    if (accountId === null) {
      return [];
    }
    return shareDestinationSections(
      {
        viewerId: accountId,
        channels: workspace.channels,
        conversations: workspace.conversations,
        hiddenConversations: workspace.hiddenConversations,
        readState: workspace.readState,
        presence: workspace.live.presence,
        notify: workspace.notify,
      },
      query,
    );
  }, [accountId, workspace, query]);

  const leave = () => {
    shareActions.cancel();
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace("/home");
    }
  };

  const pickDestination = (row: SidebarRow) => {
    if (accountId === null || workspaceId === null || incoming === null || incoming.preparing) {
      return;
    }
    const delivered = shareActions.deliverToChannel({
      accountId,
      workspaceId,
      channelId: row.id,
    });
    if (delivered) {
      router.replace(`/channel/${encodeURIComponent(row.id)}`);
    }
  };

  const canPickDestination =
    incoming !== null &&
    !incoming.preparing &&
    (incoming.text !== "" || (fileCheck !== null && fileCheck.accepted.length > 0));

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View
        style={[
          styles.header,
          { paddingHorizontal: spacing.lg, gap: spacing.sm, borderBottomColor: colors.border },
        ]}
      >
        <Pressable accessibilityRole="button" onPress={leave} hitSlop={8}>
          <AppText variant="callout" color="secondary">
            Cancel
          </AppText>
        </Pressable>
        <AppText variant="headline" numberOfLines={1} style={styles.headerTitle} align="center">
          Share to
        </AppText>
        {canSwitchWorkspace && currentWorkspace !== undefined ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Workspace ${currentWorkspace.name}, switch workspace`}
            onPress={() => setSwitchingWorkspace(true)}
            style={({ pressed }) => [
              styles.wsPill,
              {
                backgroundColor: pressed ? colors.hover : colors.surface,
                borderColor: colors.border,
                borderRadius: radii.md,
              },
            ]}
          >
            <AppText variant="caption" numberOfLines={1} style={styles.wsName}>
              {currentWorkspace.name}
            </AppText>
            <ChevronDown size={13} color={colors.secondary} strokeWidth={iconStroke.smallChevron} />
          </Pressable>
        ) : (
          <View style={styles.headerSpacer} />
        )}
      </View>

      <KeyboardAvoidingView behavior="padding" style={styles.fill}>
        {incoming === null ? (
          <View style={[styles.center, { padding: spacing.xl }]}>
            <ActivityIndicator color={colors.secondary} />
          </View>
        ) : (
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ padding: spacing.lg, gap: spacing.md }}
          >
            {/* Preview of what another app shared */}
            <View
              style={[
                styles.preview,
                {
                  backgroundColor: colors.surface,
                  borderColor: colors.border,
                  borderRadius: radii.lg,
                  padding: spacing.md,
                  gap: spacing.sm,
                },
              ]}
            >
              {incoming.preparing ? (
                <View style={[styles.row, { gap: spacing.sm }]}>
                  <ActivityIndicator size="small" color={colors.secondary} />
                  <AppText variant="footnote" color="secondary">
                    Preparing shared files…
                  </AppText>
                </View>
              ) : null}

              {incoming.text !== "" ? (
                <View style={[styles.row, { gap: spacing.sm, alignItems: "flex-start" }]}>
                  {incoming.webUrl !== null ? (
                    <View
                      style={[
                        styles.linkIcon,
                        { backgroundColor: colors.surfaceMuted, borderRadius: radii.sm },
                      ]}
                    >
                      <Link size={14} color={colors.secondary} strokeWidth={iconStroke.regular} />
                    </View>
                  ) : null}
                  <View style={styles.fill}>
                    {incoming.title !== null && incoming.title !== incoming.text ? (
                      <AppText variant="callout" numberOfLines={1}>
                        {incoming.title}
                      </AppText>
                    ) : null}
                    <AppText
                      variant="footnote"
                      color={incoming.title !== null ? "secondary" : "onSurface"}
                      numberOfLines={3}
                    >
                      {incoming.text}
                    </AppText>
                  </View>
                </View>
              ) : null}

              {incoming.files.length > 0 ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ gap: spacing.sm }}
                >
                  {incoming.files.map((file, index) => (
                    <View
                      key={`${file.uri}-${String(index)}`}
                      style={[
                        styles.fileChip,
                        {
                          backgroundColor: colors.surfacePaper,
                          borderColor: colors.border,
                          borderRadius: radii.md,
                          padding: spacing.xs,
                          gap: spacing.xs,
                        },
                      ]}
                    >
                      {file.isImage && file.uri.startsWith("file://") ? (
                        <Image
                          source={{ uri: file.uri }}
                          style={[
                            styles.thumb,
                            { borderRadius: radii.sm, backgroundColor: colors.surfaceMuted },
                          ]}
                        />
                      ) : (
                        <View
                          style={[
                            styles.badgeBox,
                            { borderRadius: radii.sm, backgroundColor: colors.surfaceMuted },
                          ]}
                        >
                          <AppText variant="label" color="secondary" numberOfLines={1}>
                            {extensionBadge(file.name)}
                          </AppText>
                        </View>
                      )}
                      <View style={styles.fileMeta}>
                        <AppText variant="caption" numberOfLines={1}>
                          {file.name}
                        </AppText>
                        {file.size > 0 ? (
                          <AppText variant="caption" color="secondary" numberOfLines={1}>
                            {fileSizeLabel(file.size)}
                          </AppText>
                        ) : null}
                      </View>
                    </View>
                  ))}
                </ScrollView>
              ) : null}
            </View>

            {incoming.problem !== null ? (
              <Banner tone="problem" message={incoming.problem} />
            ) : null}

            {fileCheck !== null && fileCheck.problems.length > 0 ? (
              <Banner tone="problem" message={fileCheck.problems.join(" ")} />
            ) : null}

            {!incoming.preparing && !canPickDestination ? (
              <Button label="Done" onPress={leave} />
            ) : (
              <>
                <View
                  style={[
                    styles.searchBar,
                    {
                      backgroundColor: colors.surface,
                      borderColor: colors.border,
                      borderRadius: radii.md,
                      paddingHorizontal: spacing.md,
                      gap: spacing.sm,
                    },
                  ]}
                >
                  <Search size={16} color={colors.secondary} strokeWidth={iconStroke.regular} />
                  <TextInput
                    accessibilityLabel="Search channels and people"
                    value={query}
                    onChangeText={setQuery}
                    placeholder="Search channels and people"
                    placeholderTextColor={colors.secondary}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[typography.body, styles.searchInput, { color: colors.onSurface }]}
                  />
                  {query === "" ? null : (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Clear search"
                      onPress={() => setQuery("")}
                      hitSlop={8}
                    >
                      <X size={16} color={colors.secondary} strokeWidth={iconStroke.regular} />
                    </Pressable>
                  )}
                </View>

                {workspace.status !== "ready" && sections.length === 0 ? (
                  <View style={[styles.center, { paddingVertical: spacing.xl }]}>
                    <ActivityIndicator color={colors.secondary} />
                  </View>
                ) : sections.length === 0 ? (
                  <View style={[styles.center, { paddingVertical: spacing.xl }]}>
                    <AppText variant="footnote" color="secondary" align="center">
                      {query.trim() === ""
                        ? "No channels or direct messages yet."
                        : `No channels or people matching "${query.trim()}".`}
                    </AppText>
                  </View>
                ) : (
                  sections.map((section) => (
                    <View key={section.key} style={{ gap: spacing.xs }}>
                      <AppText
                        variant="label"
                        color="secondary"
                        style={{ paddingHorizontal: spacing.xs }}
                      >
                        {section.title.toUpperCase()}
                      </AppText>
                      <Card inset={spacing.md + 32 + spacing.md}>
                        {section.rows.map((row) => (
                          <Pressable
                            key={row.id}
                            accessibilityRole="button"
                            accessibilityLabel={
                              row.kind === "channel"
                                ? `Share to #${row.title}`
                                : `Share to ${row.title}`
                            }
                            accessibilityState={{ disabled: incoming.preparing }}
                            disabled={incoming.preparing}
                            onPress={() => pickDestination(row)}
                            style={({ pressed }) => [
                              styles.destRow,
                              { padding: spacing.md, gap: spacing.md },
                              pressed && { backgroundColor: colors.hover },
                            ]}
                          >
                            <RowAvatar
                              kind={row.kind}
                              isPrivate={row.isPrivate}
                              people={row.avatarPeople}
                              size={32}
                            />
                            <View style={styles.fill}>
                              <View style={[styles.row, { gap: spacing.xs }]}>
                                <AppText variant="callout" numberOfLines={1} style={styles.shrink}>
                                  {row.kind === "channel" ? `#${row.title}` : row.title}
                                </AppText>
                                {row.slack ? (
                                  <QuietLabel
                                    label="Slack"
                                    accessibilityLabel="Synced with Slack"
                                  />
                                ) : null}
                                {row.external ? (
                                  <QuietLabel
                                    label="EXT"
                                    accessibilityLabel="Shared with another company"
                                    tone="external"
                                  />
                                ) : null}
                              </View>
                              {row.company === null ? null : (
                                <AppText variant="caption" color="secondary" numberOfLines={1}>
                                  {row.company}
                                </AppText>
                              )}
                            </View>
                            <ChevronRight
                              size={16}
                              color={colors.secondary}
                              strokeWidth={iconStroke.chevron}
                            />
                          </Pressable>
                        ))}
                      </Card>
                    </View>
                  ))
                )}
              </>
            )}
          </ScrollView>
        )}
      </KeyboardAvoidingView>

      <WorkspaceSwitcherSheet
        visible={switchingWorkspace}
        activeWorkspaceId={workspaceId}
        onClose={() => setSwitchingWorkspace(false)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  shrink: { flexShrink: 1 },
  row: { flexDirection: "row", alignItems: "center" },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  header: {
    minHeight: 52,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitle: { flex: 1 },
  headerSpacer: { width: 48 },
  wsPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderWidth: StyleSheet.hairlineWidth * 2,
    maxWidth: 132,
  },
  wsName: { flexShrink: 1 },
  preview: {
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  linkIcon: {
    width: 28,
    height: 28,
    alignItems: "center",
    justifyContent: "center",
  },
  fileChip: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: StyleSheet.hairlineWidth * 2,
    maxWidth: 200,
  },
  thumb: { width: 36, height: 36 },
  badgeBox: {
    width: 36,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 2,
  },
  fileMeta: { maxWidth: 140 },
  searchBar: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 44,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  searchInput: { flex: 1, paddingVertical: 8 },
  destRow: {
    flexDirection: "row",
    alignItems: "center",
  },
});

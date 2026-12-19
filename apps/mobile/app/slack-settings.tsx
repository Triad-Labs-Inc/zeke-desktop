import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  type AlertButton,
  FlatList,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { SlackLinkTarget } from "../src/lib/apiClient.ts";
import {
  botStatusLine,
  dmSyncIsOn,
  dmSyncLine,
  dmSyncModeOf,
  filterByName,
  ownAccountLine,
  readMarkLines,
  slackAbilitiesOf,
  slackChannelRowAccessibility,
  slackChannelRowLine,
  slackChannelRowName,
  startDmSyncConfirmation,
  stopDmSyncConfirmation,
  workspaceStatusLine,
} from "../src/lib/slackModel.ts";
import type { SlackChannel, SlackLinkChoice } from "../src/lib/wire.ts";
import {
  useCurrentWorkspace,
  useSlack,
  useWorkspace,
  useWorkspaceRole,
} from "../src/state/AppSessionProvider.tsx";
import type { SlackController, SlackSnapshot } from "../src/state/slackController.ts";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { AppText } from "../src/ui/AppText.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Button } from "../src/ui/Button.tsx";
import { Card, CardRow } from "../src/ui/Card.tsx";
import { ChannelName } from "../src/ui/ChannelName.tsx";
import { QuietLabel } from "../src/ui/Marks.tsx";
import { ScreenContainer } from "../src/ui/ScreenContainer.tsx";
import { ScreenHeader } from "../src/ui/ScreenHeader.tsx";
import { SearchField } from "../src/ui/SearchField.tsx";
import { Sheet } from "../src/ui/Sheet.tsx";
import { SmallButton } from "../src/ui/SmallButton.tsx";
import { SwitchRow } from "../src/ui/SwitchRow.tsx";

/** How long typing rests before the Slack channels are searched. */
const searchDelayMs = 250;

function SectionTitle({ children }: { readonly children: string }) {
  return (
    <AppText variant="footnote" color="secondary" accessibilityRole="header">
      {children}
    </AppText>
  );
}

/**
 * Zeke Sync, the Slack bridge, for the workspace on screen: its Slack
 * connection, the person's own Slack account and direct messages (theirs
 * alone), and the Slack channels with their links. Every control asks
 * `@zeke/shared/workspacePermissions` with the person's role
 * (`slackAbilitiesOf`); the server checks again. Another workspace or
 * account starts the screen over, so a search or an open Link sheet never
 * carries into the other.
 */
export default function SlackSettingsScreen() {
  const { workspace } = useWorkspace();
  return <SlackSettings key={`${workspace.accountId ?? ""}:${workspace.workspaceId ?? ""}`} />;
}

function SlackSettings() {
  const { colors, spacing } = useTheme();
  const role = useWorkspaceRole();
  const workspace = useCurrentWorkspace();
  const { slack, actions } = useSlack();
  const [query, setQuery] = useState("");
  const [linking, setLinking] = useState<SlackChannel | null>(null);
  const { connection } = slack;
  const abilities = slackAbilitiesOf(role, connection);

  useEffect(() => {
    if (query.trim() === slack.channels.query) {
      return undefined;
    }
    const timer = setTimeout(() => {
      void actions.searchChannels(query.trim());
    }, searchDelayMs);
    return () => clearTimeout(timer);
  }, [query, slack.channels.query, actions]);

  if (connection === null || role === null) {
    return (
      <ScreenContainer>
        <ScreenHeader title="Zeke Sync" variant="inline" />
        {slack.status === "error" ? (
          <Banner
            tone="offline"
            message={slack.problem ?? "Zeke couldn't load Zeke Sync."}
            actionLabel="Try again"
            onAction={() => {
              void actions.reload();
            }}
          />
        ) : (
          <ActivityIndicator accessibilityLabel="Loading Zeke Sync" color={colors.secondary} />
        )}
      </ScreenContainer>
    );
  }

  const confirmUnlink = (row: SlackChannel) => {
    const link = row.link;
    if (link === null) {
      return;
    }
    Alert.alert(
      `Stop syncing #${row.name}?`,
      "New messages stop going between Slack and Zeke. What is here stays.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Stop syncing",
          style: "destructive",
          // A failure shows in the screen's notice (`SlackSnapshot.notice`).
          onPress: () => {
            void actions.unlink(row.id, link.id);
          },
        },
      ],
    );
  };

  const channels = slack.channels;
  const header = (
    <View style={{ gap: spacing.lg, paddingBottom: spacing.sm }}>
      <ScreenHeader title="Zeke Sync" variant="inline" />
      {slack.notice === null ? null : (
        <Banner
          tone="problem"
          message={slack.notice}
          actionLabel="Dismiss"
          onAction={actions.dismissNotice}
        />
      )}
      {slack.problem === null ? null : (
        <Banner
          tone="offline"
          message={slack.problem}
          actionLabel="Try again"
          onAction={() => {
            void actions.reload();
          }}
        />
      )}

      <WorkspaceSection slack={slack} actions={actions} canRefresh={abilities.manage} />
      {abilities.connectOwn ? <OwnAccountSection slack={slack} actions={actions} /> : null}
      {abilities.connectOwn ? (
        <DmSyncSection
          slack={slack}
          actions={actions}
          workspaceName={workspace?.name ?? "this workspace"}
        />
      ) : null}

      {abilities.seeChannels ? (
        <View style={{ gap: spacing.sm }}>
          <SectionTitle>
            {connection.channels?.count === null || connection.channels?.count === undefined
              ? "Slack channels"
              : `Slack channels · ${String(connection.channels.count)}`}
          </SectionTitle>
          <SearchField label="Search Slack channels" value={query} onChange={setQuery} />
          {channels.problem === null ? null : (
            <Banner
              tone="offline"
              message={channels.problem}
              actionLabel="Try again"
              onAction={() => {
                void actions.searchChannels(channels.query);
              }}
            />
          )}
          {channels.status === "loading" ? (
            <ActivityIndicator
              accessibilityLabel="Loading Slack channels"
              color={colors.secondary}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );

  const rows = abilities.seeChannels && channels.status !== "loading" ? channels.rows : [];

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <FlatList
        data={rows}
        keyExtractor={(row) => row.id}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{ padding: spacing.xl }}
        ListHeaderComponent={header}
        onEndReachedThreshold={0.5}
        onEndReached={() => {
          void actions.loadMoreChannels();
        }}
        ListEmptyComponent={
          abilities.seeChannels && channels.status === "ready" ? (
            <AppText color="secondary" style={{ paddingVertical: spacing.md }}>
              {channels.query === ""
                ? "Zeke hasn't read any Slack channels yet."
                : "Nothing matches."}
            </AppText>
          ) : undefined
        }
        ListFooterComponent={
          channels.loadingMore ? (
            <ActivityIndicator accessibilityLabel="Loading more" color={colors.secondary} />
          ) : undefined
        }
        renderItem={({ item: row, index }) => (
          <CardRow index={index} count={rows.length} inset={spacing.lg}>
            <View style={[styles.row, { padding: spacing.md, gap: spacing.md }]}>
              <View
                style={styles.fill}
                accessible
                accessibilityLabel={slackChannelRowAccessibility(row)}
              >
                <View style={[styles.row, { gap: spacing.xs }]}>
                  <AppText numberOfLines={1} style={styles.shrink}>
                    {slackChannelRowName(row)}
                  </AppText>
                  {row.isShared ? (
                    <QuietLabel
                      label="EXT"
                      accessibilityLabel="Shared with another company"
                      tone="external"
                    />
                  ) : null}
                </View>
                <AppText variant="footnote" color="secondary" numberOfLines={3}>
                  {slackChannelRowLine(row)}
                </AppText>
              </View>
              {abilities.manage && row.link !== null ? (
                <SmallButton
                  label="Unlink"
                  accessibilityLabel={`Stop syncing #${row.name}`}
                  tone="problem"
                  busy={slack.busyRowId === row.id}
                  disabled={slack.busy !== null}
                  onPress={() => confirmUnlink(row)}
                />
              ) : null}
              {abilities.manage && row.link === null && !row.isArchived ? (
                <SmallButton
                  label="Link"
                  accessibilityLabel={`Link #${row.name} to a channel`}
                  busy={slack.busyRowId === row.id}
                  disabled={slack.busy !== null}
                  onPress={() => setLinking(row)}
                />
              ) : null}
            </View>
          </CardRow>
        )}
      />
      <LinkSheet row={linking} actions={actions} onClose={() => setLinking(null)} />
    </SafeAreaView>
  );
}

function WorkspaceSection({
  slack,
  actions,
  canRefresh,
}: {
  readonly slack: SlackSnapshot;
  readonly actions: SlackController;
  readonly canRefresh: boolean;
}) {
  const { spacing } = useTheme();
  const connection = slack.connection;
  if (connection === null) {
    return null;
  }
  const bot = botStatusLine(connection);
  return (
    <View style={{ gap: spacing.sm }}>
      <SectionTitle>Workspace</SectionTitle>
      <Card>
        <View style={{ padding: spacing.lg, gap: spacing.xs }}>
          <AppText variant="headline">{connection.workspace?.teamName ?? "Slack"}</AppText>
          <AppText variant="footnote" color="secondary">
            {workspaceStatusLine(connection)}
          </AppText>
          {bot === null ? null : (
            <AppText variant="footnote" color="secondary">
              {bot}
            </AppText>
          )}
          {canRefresh ? (
            <View style={[styles.row, { paddingTop: spacing.sm }]}>
              <SmallButton
                label="Read from Slack again"
                accessibilityLabel="Read the people and channels from Slack again"
                busy={slack.busy === "refresh"}
                disabled={slack.busy !== null}
                onPress={() => {
                  void actions.refreshFromSlack();
                }}
              />
            </View>
          ) : null}
        </View>
      </Card>
    </View>
  );
}

function OwnAccountSection({
  slack,
  actions,
}: {
  readonly slack: SlackSnapshot;
  readonly actions: SlackController;
}) {
  const { spacing } = useTheme();
  const connection = slack.connection;
  if (connection === null) {
    return null;
  }
  const account = connection.account;
  const people = connection.people ?? null;
  const notFound =
    account?.status !== "connected" &&
    people !== null &&
    people.readAt !== null &&
    !people.ownPersonFound;
  const dmOn = (connection.dmSync?.totalConversations ?? 0) > 0;

  const confirmDisconnect = () => {
    const buttons: Array<AlertButton> = [
      { text: "Cancel", style: "cancel" },
      {
        text: "Disconnect",
        style: "destructive",
        onPress: () => {
          void actions.disconnectOwn(false);
        },
      },
    ];
    if (dmOn) {
      buttons.push({
        text: "Disconnect and remove DM copies",
        style: "destructive",
        onPress: () => {
          void actions.disconnectOwn(true);
        },
      });
    }
    Alert.alert(
      "Disconnect your Slack account?",
      "What you write in linked channels stops going to Slack as you. What is here stays.",
      buttons,
    );
  };

  return (
    <View style={{ gap: spacing.sm }}>
      <SectionTitle>Your Slack account</SectionTitle>
      <Card>
        <View style={{ padding: spacing.lg, gap: spacing.xs }}>
          <AppText variant="headline">
            {account === null
              ? "Not connected"
              : account.status === "connected"
                ? "Connected"
                : "Needs connecting again"}
          </AppText>
          <AppText variant="footnote" color="secondary">
            {ownAccountLine(connection)}
          </AppText>
          {account?.status === "connected" && account.readMarks !== undefined ? (
            <AppText variant="footnote" color="secondary">
              {readMarkLines[account.readMarks]}
            </AppText>
          ) : null}
          {notFound ? (
            <AppText variant="footnote" color="secondary">
              Zeke found no one in Slack with your email.
            </AppText>
          ) : null}
          {slack.connecting === "browser" || slack.connecting === "starting" ? (
            <AppText variant="footnote" color="secondary">
              Approve Zeke Sync in Slack, and Zeke opens again by itself.
            </AppText>
          ) : null}
          {slack.connecting === "finishing" ? (
            <AppText variant="footnote" color="secondary">
              Finishing connecting Slack…
            </AppText>
          ) : null}
        </View>
      </Card>
      {account?.status === "connected" ? (
        <Button
          variant="plain"
          label="Disconnect your Slack account"
          busy={slack.busy === "disconnect"}
          disabled={slack.busy !== null || slack.connecting !== "idle"}
          onPress={confirmDisconnect}
        />
      ) : (
        <Button
          variant="secondary"
          label={account === null ? "Connect your Slack account" : "Connect again"}
          accessibilityHint="Opens Slack to approve Zeke Sync for your own account"
          busy={slack.connecting !== "idle"}
          disabled={slack.busy !== null}
          onPress={() => {
            void actions.connectOwn();
          }}
        />
      )}
    </View>
  );
}

function DmSyncSection({
  slack,
  actions,
  workspaceName,
}: {
  readonly slack: SlackSnapshot;
  readonly actions: SlackController;
  readonly workspaceName: string;
}) {
  const { spacing } = useTheme();
  const mode = dmSyncModeOf(slack.connection, slack.needsDmPermission);
  if (mode.kind === "hidden") {
    return null;
  }
  const line = dmSyncLine(mode, workspaceName);
  const reconnect =
    mode.kind === "revoked-account" ||
    mode.kind === "revoked-permission" ||
    mode.kind === "permission-prompt";
  const showSwitch =
    mode.kind === "admin-disabled" ||
    mode.kind === "removing" ||
    mode.kind === "backfilling" ||
    mode.kind === "active" ||
    mode.kind === "off";

  const confirmStart = () => {
    const words = startDmSyncConfirmation(workspaceName);
    Alert.alert(words.title, words.message, [
      { text: "Cancel", style: "cancel" },
      {
        text: words.action,
        onPress: () => {
          void actions.startDmSync();
        },
      },
    ]);
  };

  const confirmStop = () => {
    const words = stopDmSyncConfirmation;
    Alert.alert(words.title, words.message, [
      { text: "Cancel", style: "cancel" },
      {
        text: words.keep,
        onPress: () => {
          void actions.stopDmSync(false);
        },
      },
      {
        text: words.remove,
        style: "destructive",
        onPress: () => {
          void actions.stopDmSync(true);
        },
      },
    ]);
  };

  return (
    <View style={{ gap: spacing.sm }}>
      <SectionTitle>Your direct messages</SectionTitle>
      <Card>
        {showSwitch ? (
          <SwitchRow
            label="Bring in your Slack direct messages"
            detail={line}
            value={dmSyncIsOn(mode)}
            disabled={
              mode.kind === "admin-disabled" ||
              mode.kind === "removing" ||
              slack.busy !== null ||
              slack.connecting !== "idle"
            }
            onChange={(next) => (next ? confirmStart() : confirmStop())}
          />
        ) : (
          <View style={{ padding: spacing.lg }}>
            <AppText variant="footnote" color="secondary">
              {line}
            </AppText>
          </View>
        )}
      </Card>
      {reconnect ? (
        <Button
          variant="secondary"
          label={mode.kind === "revoked-account" ? "Connect again" : "Reconnect Slack"}
          busy={slack.connecting !== "idle"}
          disabled={slack.busy !== null}
          onPress={() => {
            void actions.connectOwn({ dms: mode.kind !== "revoked-account" });
          }}
        />
      ) : null}
      <AppText variant="caption" color="secondary">
        Nobody else can see or change these.
      </AppText>
    </View>
  );
}

/** Where a Slack channel is linked: a new channel of its name, or one the person picks. */
function LinkSheet({
  row,
  actions,
  onClose,
}: {
  readonly row: SlackChannel | null;
  readonly actions: SlackController;
  readonly onClose: () => void;
}) {
  return (
    <Sheet
      visible={row !== null}
      title={row === null ? "Link" : `Link #${row.name}`}
      scrollable={false}
      onClose={onClose}
    >
      {/* Keyed by the row, so each Slack channel starts with its own empty search. */}
      {row === null ? null : (
        <LinkChoices key={row.id} row={row} actions={actions} onClose={onClose} />
      )}
    </Sheet>
  );
}

function LinkChoices({
  row,
  actions,
  onClose,
}: {
  readonly row: SlackChannel;
  readonly actions: SlackController;
  readonly onClose: () => void;
}) {
  const { colors, spacing } = useTheme();
  const [query, setQuery] = useState("");
  const [choices, setChoices] = useState<ReadonlyArray<SlackLinkChoice> | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const shown = useMemo(() => filterByName(choices ?? [], query), [choices, query]);
  const rowId = row.id;
  /** Whether these choices still show: a late answer then sets nothing and closes no other sheet. */
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  useEffect(() => {
    let current = true;
    void actions.linkChoices(rowId).then((result) => {
      if (!current) {
        return;
      }
      if (result.ok) {
        setChoices(result.value);
      } else {
        setProblem(result.problem);
        setChoices([]);
      }
    });
    return () => {
      current = false;
    };
  }, [rowId, actions]);

  const link = (target: SlackLinkTarget, key: string) => {
    setBusyId(key);
    void actions.link(rowId, target).then((result) => {
      if (!live.current) {
        return;
      }
      setBusyId(null);
      if (result.ok) {
        onClose();
      } else {
        setProblem(result.problem);
      }
    });
  };

  return (
    <>
      {problem === null ? null : <Banner tone="problem" message={problem} />}
      <Button
        variant="secondary"
        label={`New channel #${row.name}`}
        accessibilityHint="Makes a channel of this name in Zeke and syncs it with Slack"
        busy={busyId === "new"}
        disabled={busyId !== null}
        onPress={() => link({ kind: "new" }, "new")}
      />
      <AppText variant="footnote" color="secondary">
        Or sync it with a channel that exists:
      </AppText>
      <SearchField label="Search channels" value={query} onChange={setQuery} />
      {choices === null ? (
        <ActivityIndicator accessibilityLabel="Loading channels" color={colors.secondary} />
      ) : null}
      <FlatList
        data={shown}
        keyExtractor={(choice) => choice.id}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ paddingBottom: spacing.xl }}
        ListEmptyComponent={
          choices === null ? undefined : (
            <AppText color="secondary" align="center">
              {query.trim() === "" ? "No channel can take this link." : "Nothing matches."}
            </AppText>
          )
        }
        renderItem={({ item: choice, index }) => (
          <CardRow index={index} count={shown.length} inset={spacing.lg}>
            <View style={[styles.row, { padding: spacing.md, gap: spacing.md }]}>
              <View style={styles.fill}>
                <ChannelName name={choice.name} isPrivate={choice.visibility === "private"} />
                <AppText variant="footnote" color="secondary">
                  {choice.memberCount === 1 ? "1 person" : `${String(choice.memberCount)} people`}
                </AppText>
              </View>
              <SmallButton
                label="Link"
                accessibilityLabel={`Sync with ${choice.visibility === "private" ? choice.name : `#${choice.name}`}`}
                busy={busyId === choice.id}
                disabled={busyId !== null}
                onPress={() => link({ kind: "existing", channelId: choice.id }, choice.id)}
              />
            </View>
          </CardRow>
        )}
      />
    </>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  shrink: { flexShrink: 1 },
  row: { flexDirection: "row", alignItems: "center" },
});

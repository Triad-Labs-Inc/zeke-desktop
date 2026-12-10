import { channelNameMaxLength } from "@zeke/shared/channelNames";
import { canManageSlack, syncedChannelArchiveRefusal } from "@zeke/shared/workspacePermissions";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  addableMembersOf,
  archiveConfirmation,
  canRemoveMemberFrom,
  channelAbilitiesOf,
  channelDescriptionProblem,
  channelNameHint,
  channelNameProblem,
  createdLine,
  descriptionCount,
  filterChannelMembers,
  formatDay,
  isArchivedChannel,
  leaveConfirmation,
  peopleCount,
  toChannelName,
} from "../../../src/lib/channelManagementModel.ts";
import { roleLabel } from "../../../src/lib/roleNames.ts";
import {
  botPostsLine,
  channelSyncLine,
  historyDetail,
  historyTitle,
  sharedInviteLine,
} from "../../../src/lib/slackModel.ts";
import type { Channel, ChannelMember, WorkspaceRole } from "../../../src/lib/wire.ts";
import {
  canSetChannelRetention,
  channelKeepOf,
  type ChannelRetentionOption,
  channelRetentionOptionLabel,
  channelRetentionOptions,
  isShorterRetention,
  retentionConfirmation,
  retentionLabel,
  workspaceKeepOf,
} from "../../../src/lib/workspaceSettingsModel.ts";
import {
  useCurrentWorkspace,
  useSlack,
  useWorkspace,
  useWorkspaceRole,
} from "../../../src/state/AppSessionProvider.tsx";
import type {
  ChannelDetailsController,
  ChannelWrite,
} from "../../../src/state/channelDetailsController.ts";
import { useChannelDetails } from "../../../src/state/useManagement.ts";
import type { ActionResult } from "../../../src/state/workspaceController.ts";
import { useTheme } from "../../../src/theme/ThemeProvider.tsx";
import { AppText } from "../../../src/ui/AppText.tsx";
import { Avatar } from "../../../src/ui/Avatar.tsx";
import { Banner } from "../../../src/ui/Banner.tsx";
import { Button } from "../../../src/ui/Button.tsx";
import { CardRow } from "../../../src/ui/Card.tsx";
import { ChannelName } from "../../../src/ui/ChannelName.tsx";
import { ChoiceRows } from "../../../src/ui/ChoiceRows.tsx";
import { QuietLabel } from "../../../src/ui/Marks.tsx";
import { ScreenContainer } from "../../../src/ui/ScreenContainer.tsx";
import { ScreenHeader } from "../../../src/ui/ScreenHeader.tsx";
import { SearchField } from "../../../src/ui/SearchField.tsx";
import { Sheet } from "../../../src/ui/Sheet.tsx";
import { SmallButton } from "../../../src/ui/SmallButton.tsx";
import { TextInputField } from "../../../src/ui/TextInputField.tsx";

/**
 * A channel's details: its name, who can find it, whether it is archived,
 * what it is for, who made it, its people, and what the person may change.
 * Every control asks `@zeke/shared/workspacePermissions` with their role,
 * whether they made it and are in it, and the channel's state.
 */
export default function ChannelDetailsScreen() {
  const { channelId } = useLocalSearchParams<{ channelId: string }>();
  return <ChannelDetails key={channelId} channelId={channelId} />;
}

/** Long lists of people get a search box. */
const searchFrom = 8;

function ChannelDetails({ channelId }: { readonly channelId: string }) {
  const router = useRouter();
  const { colors, spacing } = useTheme();
  const { workspace } = useWorkspace();
  const role = useWorkspaceRole();
  const { details, actions } = useChannelDetails(channelId);
  const [problem, setProblem] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [memberQuery, setMemberQuery] = useState("");
  const viewerId = workspace.accountId ?? "";
  const { channel } = details;
  const members = useMemo(() => details.members ?? [], [details.members]);
  const shownMembers = useMemo(
    () => filterChannelMembers(members, memberQuery),
    [members, memberQuery],
  );

  useEffect(() => {
    if (details.status === "closed") {
      router.back();
    } else if (details.status === "left") {
      router.dismissTo("/home");
    }
  }, [details.status, router]);

  const report = (result: Promise<ActionResult<unknown>>) => {
    void result.then((done) => setProblem(done.ok ? null : done.problem));
  };

  if (channel === null || role === null) {
    return (
      <ScreenContainer>
        <ScreenHeader title="Channel details" variant="inline" />
        {details.status === "gone" ? (
          <AppText color="secondary" align="center">
            This channel isn't available any more.
          </AppText>
        ) : details.status === "error" ? (
          <Banner
            tone="offline"
            message={details.problem ?? "Zeke couldn't load this channel."}
            actionLabel="Try again"
            onAction={actions.retry}
          />
        ) : (
          <ActivityIndicator accessibilityLabel="Loading channel" color={colors.secondary} />
        )}
      </ScreenContainer>
    );
  }

  const can = channelAbilitiesOf(channel, role);
  const archived = isArchivedChannel(channel);
  const created = createdLine(channel, formatDay);
  const loadingMembers = details.members === null && details.membersProblem === null;

  const confirmArchive = (choice: "archive" | "unarchive") => {
    const words = archiveConfirmation(choice, channel.name);
    Alert.alert(words.title, words.message, [
      { text: "Cancel", style: "cancel" },
      {
        text: words.action,
        style: choice === "archive" ? "destructive" : "default",
        onPress: () => report(actions.setArchived(choice === "archive")),
      },
    ]);
  };

  const confirmLeave = () => {
    const words = leaveConfirmation(channel);
    Alert.alert(words.title, words.message, [
      { text: "Cancel", style: "cancel" },
      { text: words.action, style: "destructive", onPress: () => report(actions.leave()) },
    ]);
  };

  const confirmRemove = (member: ChannelMember) => {
    Alert.alert(`Remove ${member.name} from #${channel.name}?`, "They can be added back later.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Remove",
        style: "destructive",
        onPress: () => report(actions.removeMember(member.userId)),
      },
    ]);
  };

  const header = (
    <View style={{ gap: spacing.lg, paddingBottom: spacing.sm }}>
      <ScreenHeader title="Channel details" variant="inline" />
      {details.status === "gone" ? (
        <Banner tone="info" message="This channel isn't available any more." />
      ) : null}
      {problem === null ? null : (
        <Banner
          tone="problem"
          message={problem}
          actionLabel="Dismiss"
          onAction={() => setProblem(null)}
        />
      )}

      <View style={{ gap: spacing.xs }}>
        <View style={[styles.row, { gap: spacing.sm }]}>
          <ChannelName
            name={channel.name}
            isPrivate={channel.visibility === "private"}
            variant="title"
            numberOfLines={2}
          />
          {archived ? <QuietLabel label="Archived" accessibilityLabel="Archived" /> : null}
        </View>
        <AppText variant="footnote" color="secondary">
          {[
            channel.visibility === "private" ? "Private channel" : "Public channel",
            peopleCount(channel.memberCount),
          ].join(" · ")}
        </AppText>
        {created === null ? null : (
          <AppText variant="footnote" color="secondary">
            {created}
          </AppText>
        )}
      </View>

      <NameSection channel={channel} canRename={can.rename} actions={actions} busy={details.busy} />
      <DescriptionSection
        channel={channel}
        canEdit={can.editDescription}
        actions={actions}
        busy={details.busy}
      />
      {channel.slack === undefined || channel.slack === null ? null : (
        <ZekeSyncSection channel={channel} role={role} />
      )}
      <KeepMessagesSection
        channel={channel}
        role={role}
        busy={details.busy}
        actions={actions}
        report={report}
      />

      <View style={{ gap: spacing.sm }}>
        <View style={[styles.row, { gap: spacing.md }]}>
          <AppText variant="footnote" color="secondary" style={styles.fill}>
            {details.members === null ? "People" : `People · ${members.length}`}
          </AppText>
          {can.addPeople ? (
            <SmallButton label="Add people" onPress={() => setAdding(true)} />
          ) : null}
        </View>
        {members.length >= searchFrom ? (
          <SearchField label="Search people" value={memberQuery} onChange={setMemberQuery} />
        ) : null}
        {details.membersProblem === null ? null : (
          <Banner
            tone="offline"
            message={details.membersProblem}
            actionLabel="Try again"
            onAction={() => {
              void actions.reloadMembers();
            }}
          />
        )}
        {loadingMembers ? (
          <ActivityIndicator accessibilityLabel="Loading people" color={colors.secondary} />
        ) : null}
      </View>
    </View>
  );

  const footer =
    can.archive === null && !can.leave ? undefined : (
      <View style={{ gap: spacing.sm, paddingTop: spacing.lg }}>
        {can.archive === "stop-sync-first" ? (
          <AppText variant="footnote" color="secondary">
            {syncedChannelArchiveRefusal}
          </AppText>
        ) : null}
        {can.archive === "archive" || can.archive === "unarchive" ? (
          <Button
            variant="secondary"
            label={can.archive === "archive" ? "Archive channel" : "Unarchive channel"}
            busy={details.busy === "archive"}
            disabled={details.busy !== null}
            onPress={() => confirmArchive(can.archive === "archive" ? "archive" : "unarchive")}
          />
        ) : null}
        {can.leave ? (
          <Button
            variant="plain"
            label="Leave channel"
            busy={details.busy === "leave"}
            disabled={details.busy !== null}
            onPress={confirmLeave}
          />
        ) : null}
      </View>
    );

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <KeyboardAvoidingView style={styles.fill} behavior="padding">
        <FlatList
          data={details.members === null ? [] : shownMembers}
          keyExtractor={(member) => member.userId}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentContainerStyle={{ padding: spacing.xl }}
          ListHeaderComponent={header}
          ListFooterComponent={footer}
          ListEmptyComponent={
            details.members === null ? undefined : (
              <AppText color="secondary" style={{ paddingVertical: spacing.md }}>
                {memberQuery.trim() === "" ? "Nobody is in this channel." : "Nobody matches."}
              </AppText>
            )
          }
          renderItem={({ item: member, index }) => (
            <CardRow index={index} count={shownMembers.length} inset={spacing.lg}>
              <View style={[styles.row, { padding: spacing.md, gap: spacing.md }]}>
                <Avatar name={member.name} tintKey={member.userId} size={32} shape="circle" />
                <View style={styles.fill}>
                  <AppText numberOfLines={1}>
                    {member.userId === viewerId ? `${member.name} (you)` : member.name}
                  </AppText>
                  <AppText variant="footnote" color="secondary">
                    {roleLabel(member.role)}
                  </AppText>
                </View>
                {canRemoveMemberFrom(channel, role, viewerId, member) ? (
                  <SmallButton
                    label="Remove"
                    accessibilityLabel={`Remove ${member.name} from #${channel.name}`}
                    tone="problem"
                    busy={details.removingUserId === member.userId}
                    disabled={details.busy !== null}
                    onPress={() => confirmRemove(member)}
                  />
                ) : null}
              </View>
            </CardRow>
          )}
        />
      </KeyboardAvoidingView>

      <AddPeopleSheet
        visible={adding}
        channel={channel}
        role={role}
        members={members}
        busy={details.busy === "add"}
        onAdd={(userId) => actions.addMember(userId)}
        onClose={() => setAdding(false)}
      />
    </SafeAreaView>
  );
}

/**
 * A Slack-linked channel's Zeke Sync: its Slack channel, the history
 * copy's progress or why it stopped, whether Zeke Sync posts for people
 * without their own Slack, a Slack Connect invite, and for owners and
 * admins, Stop syncing and the way to Zeke Sync.
 */
function ZekeSyncSection({
  channel,
  role,
}: {
  readonly channel: Channel;
  readonly role: WorkspaceRole;
}) {
  const router = useRouter();
  const { spacing } = useTheme();
  const { slack, actions } = useSlack({ loadChannels: false });
  const [problem, setProblem] = useState<string | null>(null);
  /** Whether this section still shows: a late answer then sets nothing. */
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const link = channel.slack;
  if (link === undefined || link === null) {
    return null;
  }
  const history = link.history ?? null;
  const detail = history === null ? null : historyDetail(history);
  const invite = sharedInviteLine(link.sharedInvite);
  const bot = botPostsLine(link, slack.connection);
  const manage = canManageSlack(role);

  const confirmStop = () => {
    Alert.alert(
      `Stop syncing #${channel.name} with Slack?`,
      "New messages stop going between Slack and Zeke. What is here stays.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Stop syncing",
          style: "destructive",
          onPress: () => {
            void actions.unlinkChannel(channel.id, link.channelName).then((result) => {
              if (live.current) {
                setProblem(result.ok ? null : result.problem);
              }
            });
          },
        },
      ],
    );
  };

  return (
    <View style={{ gap: spacing.xs }}>
      <AppText variant="footnote" color="secondary" accessibilityRole="header">
        Zeke Sync
      </AppText>
      <AppText>{channelSyncLine(link)}</AppText>
      {link.shared === true ? (
        <AppText variant="footnote" color="secondary">
          Shared with another company through Slack Connect.
        </AppText>
      ) : null}
      {invite === null ? null : (
        <AppText variant="footnote" color="secondary" selectable>
          {invite}
        </AppText>
      )}
      {history === null ? null : (
        <AppText variant="footnote" color="secondary">
          {detail === null ? historyTitle(history) : `${historyTitle(history)}. ${detail}`}
        </AppText>
      )}
      {bot === null ? null : (
        <AppText variant="footnote" color="secondary">
          {bot}
        </AppText>
      )}
      {problem === null ? null : (
        <Banner
          tone="problem"
          message={problem}
          actionLabel="Dismiss"
          onAction={() => setProblem(null)}
        />
      )}
      <View style={[styles.row, { gap: spacing.sm, paddingTop: spacing.xs }]}>
        <SmallButton
          label={manage ? "Manage in Zeke Sync" : "Zeke Sync"}
          accessibilityLabel="Open Zeke Sync settings"
          onPress={() => router.push("/slack-settings")}
        />
        {manage ? (
          <SmallButton
            label="Stop syncing"
            accessibilityLabel={`Stop syncing #${channel.name} with Slack`}
            tone="problem"
            busy={slack.busy === "unlink"}
            disabled={slack.busy !== null}
            onPress={confirmStop}
          />
        ) : null}
      </View>
    </View>
  );
}

/**
 * The channel's "Keep messages": what it keeps now, worked out from its own
 * choice and the workspace's current one, for everyone the server told;
 * owners and admins choose "Workspace setting" or a time of its own. A
 * shorter time than it keeps now asks first, as the desktop app does.
 */
function KeepMessagesSection({
  channel,
  role,
  busy,
  actions,
  report,
}: {
  readonly channel: Channel;
  readonly role: WorkspaceRole;
  readonly busy: ChannelWrite | null;
  readonly actions: ChannelDetailsController;
  readonly report: (result: Promise<ActionResult<unknown>>) => void;
}) {
  const { spacing } = useTheme();
  const current = useCurrentWorkspace();
  if (channel.messageRetention === undefined || current === undefined) {
    return null;
  }
  const workspaceKeep = workspaceKeepOf(current);
  const keep = channelKeepOf(channel, workspaceKeep);
  const own = channel.messageRetention.own;

  const choose = (option: ChannelRetentionOption) => {
    if (option === own) {
      return;
    }
    const next = option ?? workspaceKeep;
    // The server's `keep` is what deletes; the one worked out here may be
    // newer (a workspace change since). Shorter than either asks first.
    const serverKeep = channel.messageRetention?.keep ?? keep;
    if (!isShorterRetention(serverKeep, next) && !isShorterRetention(keep, next)) {
      report(actions.setRetention(option));
      return;
    }
    const words = retentionConfirmation(
      { workspaceName: current.name, channelName: channel.name },
      next,
      channel.slack === undefined || channel.slack === null ? null : "Slack keeps its own copies.",
    );
    Alert.alert(words.title, words.message, [
      { text: "Cancel", style: "cancel" },
      {
        text: words.action,
        style: "destructive",
        onPress: () => report(actions.setRetention(option)),
      },
    ]);
  };

  return (
    <View style={{ gap: spacing.xs }}>
      <AppText variant="footnote" color="secondary" accessibilityRole="header">
        Keep messages
      </AppText>
      {canSetChannelRetention(channel, role) ? (
        <>
          <ChoiceRows<ChannelRetentionOption>
            groupLabel={`Keep messages in #${channel.name}`}
            value={own}
            disabled={busy !== null}
            onChoose={choose}
            options={channelRetentionOptions.map((option) => ({
              value: option,
              label: channelRetentionOptionLabel(option, workspaceKeep),
            }))}
          />
          <AppText variant="footnote" color="secondary">
            Shortening asks first.
          </AppText>
        </>
      ) : (
        <AppText>
          {own === null
            ? `${retentionLabel(keep)}, as the workspace keeps them.`
            : `${retentionLabel(keep)}, chosen for this channel.`}
        </AppText>
      )}
    </View>
  );
}

function NameSection({
  channel,
  canRename,
  actions,
  busy,
}: {
  readonly channel: Channel;
  readonly canRename: boolean;
  readonly actions: ChannelDetailsController;
  readonly busy: string | null;
}) {
  const { spacing } = useTheme();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(channel.name);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  if (!canRename) {
    return null;
  }
  if (!editing) {
    return (
      <View style={[styles.row, { gap: spacing.md }]}>
        <AppText variant="footnote" color="secondary" style={styles.fill}>
          Name
        </AppText>
        <SmallButton
          label="Rename"
          accessibilityLabel={`Rename #${channel.name}`}
          onPress={() => {
            setName(channel.name);
            setProblem(undefined);
            setEditing(true);
          }}
        />
      </View>
    );
  }
  const save = () => {
    void actions.rename(name).then((result) => {
      if (result.ok) {
        setEditing(false);
      } else {
        setProblem(result.problem);
      }
    });
  };
  return (
    <View style={{ gap: spacing.sm }}>
      <TextInputField
        label="Channel name"
        value={name}
        onChangeText={(text) => {
          setName(toChannelName(text));
          setProblem(undefined);
        }}
        hint={channelNameHint}
        error={problem ?? channelNameProblem(name, false)}
        maxLength={channelNameMaxLength}
        autoCapitalize="none"
        autoFocus
        returnKeyType="done"
        onSubmitEditing={save}
      />
      <View style={[styles.row, { gap: spacing.sm }]}>
        <SmallButton label="Cancel" onPress={() => setEditing(false)} />
        <SmallButton
          label="Save name"
          busy={busy === "rename"}
          disabled={busy !== null || name === ""}
          onPress={save}
        />
      </View>
    </View>
  );
}

function DescriptionSection({
  channel,
  canEdit,
  actions,
  busy,
}: {
  readonly channel: Channel;
  readonly canEdit: boolean;
  readonly actions: ChannelDetailsController;
  readonly busy: string | null;
}) {
  const { spacing } = useTheme();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(channel.description ?? "");
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const saved = channel.description ?? null;
  const shownProblem = problem ?? channelDescriptionProblem(text);

  if (editing && canEdit) {
    const save = () => {
      void actions.setDescription(text).then((result) => {
        if (result.ok) {
          setEditing(false);
        } else {
          setProblem(result.problem);
        }
      });
    };
    return (
      <View style={{ gap: spacing.sm }}>
        <TextInputField
          label="Description"
          value={text}
          onChangeText={(next) => {
            setText(next);
            setProblem(undefined);
          }}
          placeholder="What is this channel about?"
          error={shownProblem}
          multiline
          autoFocus
        />
        <AppText variant="caption" color={shownProblem === undefined ? "secondary" : "problem"}>
          {descriptionCount(text)}
        </AppText>
        <View style={[styles.row, { gap: spacing.sm }]}>
          <SmallButton label="Cancel" onPress={() => setEditing(false)} />
          <SmallButton
            label="Save description"
            busy={busy === "description"}
            disabled={busy !== null || channelDescriptionProblem(text) !== undefined}
            onPress={save}
          />
        </View>
      </View>
    );
  }
  return (
    <View style={{ gap: spacing.xs }}>
      <View style={[styles.row, { gap: spacing.md }]}>
        <AppText variant="footnote" color="secondary" style={styles.fill}>
          Description
        </AppText>
        {canEdit ? (
          <SmallButton
            label={saved === null ? "Add" : "Edit"}
            accessibilityLabel={saved === null ? "Add a description" : "Edit the description"}
            onPress={() => {
              setText(saved ?? "");
              setProblem(undefined);
              setEditing(true);
            }}
          />
        ) : null}
      </View>
      <AppText color={saved === null ? "secondary" : "onSurface"} selectable>
        {saved ?? "No description."}
      </AppText>
    </View>
  );
}

function AddPeopleSheet({
  visible,
  channel,
  role,
  members,
  busy,
  onAdd,
  onClose,
}: {
  readonly visible: boolean;
  readonly channel: Channel;
  readonly role: WorkspaceRole;
  readonly members: ReadonlyArray<ChannelMember>;
  readonly busy: boolean;
  readonly onAdd: (userId: string) => Promise<ActionResult>;
  readonly onClose: () => void;
}) {
  const { spacing } = useTheme();
  const { workspace } = useWorkspace();
  const [query, setQuery] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [addingId, setAddingId] = useState<string | null>(null);
  const [now] = useState(Date.now);
  const workspaceMembers = workspace.members;
  const candidates = useMemo(
    () =>
      addableMembersOf({
        channel,
        role,
        workspaceMembers,
        channelMembers: members,
        query,
        now,
      }),
    [channel, role, workspaceMembers, members, query, now],
  );
  return (
    <Sheet
      visible={visible}
      title={`Add people to #${channel.name}`}
      scrollable={false}
      onClose={onClose}
      onShow={() => {
        setQuery("");
        setProblem(null);
      }}
    >
      <SearchField label="Search people" value={query} onChange={setQuery} />
      {problem === null ? null : <Banner tone="problem" message={problem} />}
      <FlatList
        data={candidates}
        keyExtractor={(member) => member.userId}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ paddingBottom: spacing.xl }}
        ListEmptyComponent={
          <AppText color="secondary" align="center">
            {query.trim() === ""
              ? "Everyone you can add is already in this channel."
              : "Nobody matches."}
          </AppText>
        }
        renderItem={({ item: member, index }) => (
          <CardRow index={index} count={candidates.length} inset={spacing.lg}>
            <View style={[styles.row, { padding: spacing.md, gap: spacing.md }]}>
              <Avatar name={member.name} tintKey={member.userId} size={32} shape="circle" />
              <View style={styles.fill}>
                <AppText numberOfLines={1}>{member.name}</AppText>
                <AppText variant="footnote" color="secondary" numberOfLines={1}>
                  {member.role === "guest" ? `${member.email} · Guest` : member.email}
                </AppText>
              </View>
              <SmallButton
                label="Add"
                accessibilityLabel={`Add ${member.name} to #${channel.name}`}
                busy={busy && addingId === member.userId}
                disabled={busy}
                onPress={() => {
                  setAddingId(member.userId);
                  void onAdd(member.userId).then((result) => {
                    setAddingId(null);
                    setProblem(result.ok ? null : result.problem);
                  });
                }}
              />
            </View>
          </CardRow>
        )}
      />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  shrink: { flexShrink: 1 },
  row: { flexDirection: "row", alignItems: "center" },
});

import { useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  RefreshControl,
  SectionList,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { canOpenInvites } from "../src/lib/invitesModel.ts";
import {
  accessEndLine,
  canManage,
  conversationUserIdsOf,
  guestEndPresetLabels,
  guestEndPresets,
  manageAbilitiesOf,
  memberNeedle,
  memberRowDetail,
  memberRowName,
  memberSectionsOf,
  removeMemberConfirmation,
  roleChangeConfirmation,
  roleChangeLabels,
} from "../src/lib/membersModel.ts";
import { roleLabel } from "../src/lib/roleNames.ts";
import type { GrantableRole, Member, WorkspaceRole } from "../src/lib/wire.ts";
import { useCurrentWorkspace, useWorkspace } from "../src/state/AppSessionProvider.tsx";
import type {
  AccessEndChoice,
  MembersController,
  MembersSnapshot,
} from "../src/state/membersController.ts";
import { useMembers } from "../src/state/useManagement.ts";
import type { ActionResult } from "../src/state/workspaceController.ts";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { AppText } from "../src/ui/AppText.tsx";
import { Avatar } from "../src/ui/Avatar.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Button } from "../src/ui/Button.tsx";
import { Chip } from "../src/ui/Chip.tsx";
import { ScreenHeader } from "../src/ui/ScreenHeader.tsx";
import { SearchField } from "../src/ui/SearchField.tsx";
import { Sheet } from "../src/ui/Sheet.tsx";
import { SmallButton } from "../src/ui/SmallButton.tsx";
import { useMinuteClock } from "../src/ui/useMinuteClock.ts";
import { useMounted } from "../src/ui/useMounted.ts";

/**
 * Members: everyone in the workspace (every role sees them), grouped by
 * role and narrowed by name or email. Tapping someone opens a direct
 * message with them (the person's own row opens their notes); the owner
 * and admins get Manage beside the people they may change, for a role, a
 * guest's last day, or removing them, and Invite people. The body is keyed
 * by account and workspace, so a search typed in one never shows in
 * another.
 */
export default function MembersScreen() {
  const { workspace } = useWorkspace();
  return <Members key={`${workspace.accountId ?? ""}:${workspace.workspaceId ?? ""}`} />;
}

function Members() {
  const router = useRouter();
  const { colors, spacing } = useTheme();
  const { workspace, actions: workspaceActions } = useWorkspace();
  const current = useCurrentWorkspace();
  const { members: snapshot, actions } = useMembers();
  const now = useMinuteClock();
  const [query, setQuery] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [managing, setManaging] = useState<string | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  /** Grows with every tap that opens a conversation, and on leaving: only the latest may navigate. */
  const openSerial = useRef(0);
  const mounted = useMounted();
  useEffect(
    () => () => {
      openSerial.current += 1;
    },
    [],
  );

  const viewerId = workspace.accountId ?? "";
  const role: WorkspaceRole | null = current?.role ?? null;
  const viewer = role === null ? null : { userId: viewerId, role };
  const needle = memberNeedle(query);
  const sections = useMemo(
    () => memberSectionsOf(workspace.members, needle),
    [workspace.members, needle],
  );
  const loading = workspace.members.length === 0 && workspace.status !== "ready";
  const target =
    managing === null ? undefined : workspace.members.find((member) => member.userId === managing);

  const openConversation = (member: Member) => {
    openSerial.current += 1;
    const ticket = openSerial.current;
    setOpeningId(member.userId);
    void workspaceActions
      .openConversation(conversationUserIdsOf(member, viewerId))
      .then((result) => {
        if (!mounted.current || ticket !== openSerial.current) {
          return;
        }
        setOpeningId(null);
        if (result.ok) {
          router.push(`/channel/${encodeURIComponent(result.value)}`);
        } else {
          setProblem(result.problem);
        }
      });
  };

  const pullToRefresh = () => {
    setRefreshing(true);
    void workspaceActions.refresh().finally(() => {
      if (mounted.current) {
        setRefreshing(false);
      }
    });
  };

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <ScreenHeader
        title="Members"
        trailing={
          canOpenInvites(role) ? (
            <SmallButton
              label="Invite"
              accessibilityLabel="Invite people"
              onPress={() => router.push("/invites")}
            />
          ) : undefined
        }
      />
      <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.md, gap: spacing.sm }}>
        <SearchField label="Search by name or email" value={query} onChange={setQuery} />
        {workspace.problem === null ? null : (
          <Banner
            tone="offline"
            message={workspace.problem}
            actionLabel="Try again"
            onAction={() => {
              void workspaceActions.refresh();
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
      <SectionList
        sections={sections}
        keyExtractor={(member) => member.userId}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        stickySectionHeadersEnabled={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />}
        contentContainerStyle={{ paddingBottom: spacing.xl }}
        renderSectionHeader={({ section }) => (
          <AppText
            variant="footnote"
            color="secondary"
            accessibilityRole="header"
            style={{
              paddingHorizontal: spacing.lg,
              paddingTop: spacing.lg,
              paddingBottom: spacing.xs,
            }}
          >
            {`${section.title} · ${section.data.length}`}
          </AppText>
        )}
        ListEmptyComponent={
          loading ? (
            <ActivityIndicator
              accessibilityLabel="Loading members"
              color={colors.secondary}
              style={{ marginTop: spacing.xl }}
            />
          ) : (
            <AppText color="secondary" align="center" style={{ padding: spacing.xl }}>
              {needle === ""
                ? "Nobody is in this workspace yet."
                : `Nobody matches "${query.trim()}".`}
            </AppText>
          )
        }
        renderItem={({ item: member }) => {
          const name = memberRowName(member, viewerId);
          const detail = memberRowDetail(member, now);
          return (
            <View style={[styles.row, { paddingHorizontal: spacing.lg, gap: spacing.md }]}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${name}, ${detail}`}
                accessibilityHint={
                  member.userId === viewerId ? "Opens your notes" : "Opens a direct message"
                }
                accessibilityState={{ busy: openingId === member.userId }}
                onPress={() => openConversation(member)}
                style={({ pressed }) => [
                  styles.rowMain,
                  { paddingVertical: spacing.md, gap: spacing.md },
                  pressed && { opacity: 0.6 },
                ]}
              >
                <Avatar name={member.name} tintKey={member.userId} size={32} shape="circle" />
                <View style={styles.fill}>
                  <AppText variant="headline" numberOfLines={1}>
                    {name}
                  </AppText>
                  <AppText variant="footnote" color="secondary" numberOfLines={1}>
                    {detail}
                  </AppText>
                </View>
                {openingId === member.userId ? (
                  <ActivityIndicator color={colors.secondary} />
                ) : null}
              </Pressable>
              {viewer !== null && canManage(viewer, member) ? (
                <SmallButton
                  label="Manage"
                  accessibilityLabel={`Manage ${member.name}`}
                  busy={snapshot.busy?.userId === member.userId}
                  disabled={snapshot.busy !== null}
                  onPress={() => setManaging(member.userId)}
                />
              ) : null}
            </View>
          );
        }}
      />
      <ManageSheet
        target={target}
        viewerId={viewerId}
        role={role}
        workspaceName={current?.name ?? "this workspace"}
        now={now}
        snapshot={snapshot}
        actions={actions}
        onClose={() => setManaging(null)}
      />
    </SafeAreaView>
  );
}

/**
 * Manage one person: the roles the viewer may give them, a guest's last
 * day (as Invite people offers it, the end of that day on this phone), and
 * removing them. Each change asks first where it takes something away.
 */
function ManageSheet({
  target,
  viewerId,
  role,
  workspaceName,
  now,
  snapshot,
  actions,
  onClose,
}: {
  readonly target: Member | undefined;
  readonly viewerId: string;
  readonly role: WorkspaceRole | null;
  readonly workspaceName: string;
  readonly now: number;
  readonly snapshot: MembersSnapshot;
  readonly actions: MembersController;
  readonly onClose: () => void;
}) {
  const { spacing } = useTheme();
  const [problem, setProblem] = useState<string | null>(null);
  // A problem belongs to the person it was about: another one, or none, starts clear.
  const targetId = target?.userId ?? null;
  const [problemTargetId, setProblemTargetId] = useState(targetId);
  if (problemTargetId !== targetId) {
    setProblemTargetId(targetId);
    setProblem(null);
  }
  const mounted = useMounted();
  const activeTargetIdRef = useRef(targetId);
  useEffect(() => {
    activeTargetIdRef.current = targetId;
  }, [targetId]);
  const visible = target !== undefined && role !== null;
  const can =
    target === undefined || role === null
      ? null
      : manageAbilitiesOf({ userId: viewerId, role }, target);

  const report = (forUserId: string, result: Promise<ActionResult>, closeOnDone = false) => {
    void result.then((done) => {
      if (!mounted.current || activeTargetIdRef.current !== forUserId) {
        return;
      }
      setProblem(done.ok ? null : done.problem);
      if (done.ok && closeOnDone) {
        onClose();
      }
    });
  };

  const close = () => {
    onClose();
  };

  const confirmRole = (member: Member, next: GrantableRole) => {
    const words = roleChangeConfirmation(member.name, next);
    Alert.alert(words.title, words.message, [
      { text: "Cancel", style: "cancel" },
      {
        text: words.action,
        onPress: () => report(member.userId, actions.changeRole(member.userId, next)),
      },
    ]);
  };

  const confirmRemove = (member: Member) => {
    const words = removeMemberConfirmation(member.name, workspaceName);
    Alert.alert(words.title, words.message, [
      { text: "Cancel", style: "cancel" },
      {
        text: words.action,
        style: "destructive",
        onPress: () => report(member.userId, actions.remove(member.userId), true),
      },
    ]);
  };

  const setEnd = (member: Member, days: AccessEndChoice) => {
    report(member.userId, actions.setAccessEnd(member.userId, days));
  };

  return (
    <Sheet visible={visible} title={target?.name ?? "Manage"} onClose={close}>
      {target === undefined || can === null ? null : (
        <>
          <View style={{ gap: spacing.xs }}>
            <AppText selectable>{target.email}</AppText>
            <AppText variant="footnote" color="secondary">
              {memberRowDetail(target, now)}
            </AppText>
          </View>
          {problem === null ? null : (
            <Banner
              tone="problem"
              message={problem}
              actionLabel="Dismiss"
              onAction={() => setProblem(null)}
            />
          )}
          {can.roles.length === 0 ? null : (
            <View style={{ gap: spacing.sm }}>
              <AppText variant="headline" accessibilityRole="header">
                Role
              </AppText>
              <AppText variant="footnote" color="secondary">
                {`Now: ${roleLabel(target.role)}`}
              </AppText>
              {can.roles.map((next) => (
                <Button
                  key={next}
                  variant="secondary"
                  label={roleChangeLabels[next]}
                  busy={snapshot.busy?.kind === "role" && snapshot.busy.userId === target.userId}
                  disabled={snapshot.busy !== null}
                  onPress={() => confirmRole(target, next)}
                />
              ))}
            </View>
          )}
          {can.accessEnd ? (
            <View style={{ gap: spacing.sm }}>
              <AppText variant="headline" accessibilityRole="header">
                Last day of access
              </AppText>
              <AppText variant="footnote" color="secondary">
                {accessEndLine(target, now) ??
                  `${target.name} can reach ${workspaceName} until someone removes them.`}
              </AppText>
              <View style={[styles.wrap, { gap: spacing.sm }]}>
                {guestEndPresets.map((days) => (
                  <Chip
                    key={days}
                    label={guestEndPresetLabels[days]}
                    accessibilityLabel={`End access in ${guestEndPresetLabels[days]}`}
                    disabled={snapshot.busy !== null}
                    onPress={() => setEnd(target, days)}
                  />
                ))}
                {target.accessEndsAt === null ? null : (
                  <Chip
                    label="No end date"
                    accessibilityLabel="Remove the end date"
                    disabled={snapshot.busy !== null}
                    onPress={() => setEnd(target, null)}
                  />
                )}
              </View>
              {snapshot.busy?.kind === "access-end" ? (
                <AppText variant="footnote" color="secondary">
                  Saving…
                </AppText>
              ) : null}
            </View>
          ) : null}
          {can.remove ? (
            <View style={{ paddingTop: spacing.sm }}>
              <Button
                variant="plain"
                label="Remove from workspace"
                busy={snapshot.busy?.kind === "remove"}
                disabled={snapshot.busy !== null}
                onPress={() => confirmRemove(target)}
              />
            </View>
          ) : null}
        </>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  row: { flexDirection: "row", alignItems: "center" },
  rowMain: { flex: 1, flexDirection: "row", alignItems: "center" },
  wrap: { flexDirection: "row", flexWrap: "wrap" },
});

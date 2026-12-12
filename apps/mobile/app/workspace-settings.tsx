import { type RetentionChoice, retentionChoices } from "@zeke/shared/messageRetention";
import { workspaceNameMaxLength } from "@zeke/shared/workspaceNames";
import { useRouter } from "expo-router";
import { useCallback, useState } from "react";
import { ActivityIndicator, Alert, Pressable, StyleSheet, View } from "react-native";
import type { Workspace } from "../src/lib/wire.ts";
import {
  isShorterRetention,
  leaveWorkspaceConfirmation,
  linkPreviewsDetail,
  linkPreviewsOn,
  ownerCannotLeaveLine,
  retentionConfirmation,
  retentionLabel,
  retentionShorteningNote,
  storageAccessibilityValue,
  storageAmountsOf,
  storageLineOf,
  storagePercentOf,
  storageUsedWordsOf,
  workspaceKeepOf,
  workspaceRetentionDetail,
  workspaceRetentionNote,
  workspaceSettingsAbilitiesOf,
} from "../src/lib/workspaceSettingsModel.ts";
import {
  useAppSession,
  useCurrentWorkspace,
  useWorkspace,
} from "../src/state/AppSessionProvider.tsx";
import { currentWorkspaceId } from "../src/state/j1Router.ts";
import { j1StateOf } from "../src/state/sessionController.ts";
import { useWorkspaceSettings } from "../src/state/useManagement.ts";
import type { ActionResult } from "../src/state/workspaceController.ts";
import type {
  StorageView,
  WorkspaceSettingsController,
  WorkspaceSettingsSnapshot,
} from "../src/state/workspaceSettingsController.ts";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { AppText } from "../src/ui/AppText.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Button } from "../src/ui/Button.tsx";
import { Card } from "../src/ui/Card.tsx";
import { ChoiceRows } from "../src/ui/ChoiceRows.tsx";
import { Disclosure } from "../src/ui/Disclosure.tsx";
import { ScreenContainer } from "../src/ui/ScreenContainer.tsx";
import { ScreenHeader } from "../src/ui/ScreenHeader.tsx";
import { SwitchRow } from "../src/ui/SwitchRow.tsx";
import { TextInputField } from "../src/ui/TextInputField.tsx";
import { useMounted } from "../src/ui/useMounted.ts";

/**
 * Workspace settings: its name (the owner renames it), "Show link
 * previews" and "Keep messages" (owners and admins change them, everyone
 * sees how long messages are kept), its file storage (owners and admins),
 * Docs, for every public link (owners and admins, Paper M19), and Leave
 * workspace (anyone but the owner). Every control asks
 * `@zeke/shared/workspacePermissions`; the server decides.
 *
 * The body is keyed by account and workspace, so a name typed for one
 * never carries into another. Leaving moves on from here, which outlives
 * the body: into the only workspace left, or (through the route guard) the
 * picker or creating one.
 */
export default function WorkspaceSettingsScreen() {
  const router = useRouter();
  const { workspace } = useWorkspace();
  const { actions } = useAppSession();
  const onLeft = useCallback(() => {
    if (currentWorkspaceId(j1StateOf(actions.getSnapshot())) !== null) {
      router.dismissTo("/home");
    }
  }, [actions, router]);
  return (
    <WorkspaceSettings
      key={`${workspace.accountId ?? ""}:${workspace.workspaceId ?? ""}`}
      onLeft={onLeft}
    />
  );
}

function WorkspaceSettings({ onLeft }: { readonly onLeft: () => void }) {
  const router = useRouter();
  const { colors, spacing } = useTheme();
  const current = useCurrentWorkspace();
  const { settings, actions } = useWorkspaceSettings();
  const [problem, setProblem] = useState<string | null>(null);
  const mounted = useMounted();

  const report = (result: Promise<ActionResult>) => {
    void result.then((done) => {
      if (mounted.current) {
        setProblem(done.ok ? null : done.problem);
      }
    });
  };

  if (current === undefined) {
    return (
      <ScreenContainer>
        <ScreenHeader title="Workspace settings" variant="inline" />
        <AppText color="secondary">Loading your workspace…</AppText>
      </ScreenContainer>
    );
  }

  const can = workspaceSettingsAbilitiesOf(current.role);

  return (
    <ScreenContainer>
      <ScreenHeader title="Workspace settings" variant="inline" />
      {problem === null ? null : (
        <Banner
          tone="problem"
          message={problem}
          actionLabel="Dismiss"
          onAction={() => setProblem(null)}
        />
      )}

      <NameSection
        workspace={current}
        canRename={can.rename}
        busy={settings.busy}
        actions={actions}
        report={report}
      />

      <View style={{ gap: spacing.sm }}>
        <AppText variant="headline" accessibilityRole="header">
          Links
        </AppText>
        {can.linkPreviews ? (
          <Card>
            <SwitchRow
              label="Show link previews"
              detail={linkPreviewsDetail}
              value={linkPreviewsOn(current)}
              disabled={settings.busy !== null}
              onChange={(on) => report(actions.setLinkPreviews(on))}
            />
          </Card>
        ) : (
          <AppText variant="footnote" color="secondary">
            {linkPreviewsOn(current)
              ? "Link previews are on. Owners and admins change this."
              : "Link previews are off. Owners and admins change this."}
          </AppText>
        )}
      </View>

      {can.publicDocLinks ? (
        <View style={{ gap: spacing.sm }}>
          <AppText variant="headline" accessibilityRole="header">
            Docs
          </AppText>
          <Card>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Public links"
              accessibilityHint={`Every public link in ${current.name}, and one switch for all`}
              onPress={() => router.push("/docs-settings")}
              style={({ pressed }) => [
                styles.navRow,
                { padding: spacing.lg, gap: spacing.md },
                pressed && { backgroundColor: colors.hover },
              ]}
            >
              <AppText style={styles.flex}>Public links</AppText>
              <Disclosure />
            </Pressable>
          </Card>
        </View>
      ) : null}

      <RetentionSection
        workspace={current}
        canChange={can.retention}
        busy={settings.busy}
        actions={actions}
        report={report}
      />

      {can.storage ? (
        <StorageSection
          storage={settings.storage}
          onRetry={() => {
            void actions.reloadStorage();
          }}
        />
      ) : null}

      <LeaveSection
        workspace={current}
        canLeave={can.leave}
        settings={settings}
        actions={actions}
        report={report}
        onLeft={onLeft}
      />
    </ScreenContainer>
  );
}

type Report = (result: Promise<ActionResult>) => void;

function NameSection({
  workspace,
  canRename,
  busy,
  actions,
  report,
}: {
  readonly workspace: Workspace;
  readonly canRename: boolean;
  readonly busy: WorkspaceSettingsSnapshot["busy"];
  readonly actions: WorkspaceSettingsController;
  readonly report: Report;
}) {
  const { spacing } = useTheme();
  const [name, setName] = useState(workspace.name);
  // A rename from elsewhere shows here unless the person has typed one of their own.
  const [shownName, setShownName] = useState(workspace.name);
  if (shownName !== workspace.name) {
    setShownName(workspace.name);
    if (name === shownName) {
      setName(workspace.name);
    }
  }
  const trimmed = name.trim();
  const save = () => {
    if (busy !== null || trimmed.length === 0 || trimmed === workspace.name) {
      return;
    }
    report(actions.rename(name));
  };
  return (
    <View style={{ gap: spacing.sm }}>
      <AppText variant="headline" accessibilityRole="header">
        Workspace name
      </AppText>
      {canRename ? (
        <>
          <TextInputField
            label="Workspace name"
            value={name}
            onChangeText={setName}
            hint="Everyone in this workspace sees this name."
            maxLength={workspaceNameMaxLength}
            returnKeyType="done"
            onSubmitEditing={save}
          />
          <Button
            variant="secondary"
            label="Save name"
            busy={busy === "rename"}
            disabled={busy !== null || trimmed === "" || trimmed === workspace.name}
            onPress={save}
          />
        </>
      ) : (
        <>
          <AppText>{workspace.name}</AppText>
          <AppText variant="footnote" color="secondary">
            Only the workspace owner can rename it.
          </AppText>
        </>
      )}
    </View>
  );
}

function RetentionSection({
  workspace,
  canChange,
  busy,
  actions,
  report,
}: {
  readonly workspace: Workspace;
  readonly canChange: boolean;
  readonly busy: WorkspaceSettingsSnapshot["busy"];
  readonly actions: WorkspaceSettingsController;
  readonly report: Report;
}) {
  const { spacing } = useTheme();
  const keep = workspaceKeepOf(workspace);

  const choose = (next: RetentionChoice) => {
    if (next === keep) {
      return;
    }
    if (!isShorterRetention(keep, next)) {
      report(actions.setRetention(next));
      return;
    }
    const words = retentionConfirmation(
      { workspaceName: workspace.name, channelName: null },
      next,
      workspaceRetentionNote,
    );
    Alert.alert(words.title, words.message, [
      { text: "Cancel", style: "cancel" },
      {
        text: words.action,
        style: "destructive",
        onPress: () => report(actions.setRetention(next)),
      },
    ]);
  };

  return (
    <View style={{ gap: spacing.sm }}>
      <AppText variant="headline" accessibilityRole="header">
        Keep messages
      </AppText>
      <AppText variant="footnote" color="secondary">
        {workspaceRetentionDetail}
      </AppText>
      {canChange ? (
        <>
          <ChoiceRows<RetentionChoice>
            groupLabel="Keep messages"
            value={keep}
            disabled={busy !== null}
            onChoose={choose}
            options={retentionChoices.map((choice) => ({
              value: choice,
              label: retentionLabel(choice),
            }))}
          />
          <AppText variant="footnote" color="secondary">
            {retentionShorteningNote}
          </AppText>
        </>
      ) : (
        <AppText>{`Messages are kept: ${retentionLabel(keep).toLowerCase()}. Owners and admins change this.`}</AppText>
      )}
    </View>
  );
}

function StorageSection({
  storage,
  onRetry,
}: {
  readonly storage: StorageView;
  readonly onRetry: () => void;
}) {
  const { colors, radii, spacing } = useTheme();
  const value = storage.storage;
  const amounts = value === null ? null : storageAmountsOf(value);
  return (
    <View style={{ gap: spacing.sm }}>
      <AppText variant="headline" accessibilityRole="header">
        Workspace file storage
      </AppText>
      {storage.status === "error" && value === null ? (
        <Banner
          tone="offline"
          message={storage.problem ?? "Not available right now."}
          actionLabel="Try again"
          onAction={onRetry}
        />
      ) : value === null || amounts === null ? (
        <ActivityIndicator accessibilityLabel="Loading storage" color={colors.secondary} />
      ) : (
        <Card>
          <View style={{ padding: spacing.lg, gap: spacing.sm }}>
            <AppText>{`${amounts.used} of ${amounts.limit}`}</AppText>
            <View
              accessible
              accessibilityRole="progressbar"
              accessibilityLabel="Workspace file storage"
              accessibilityValue={{
                min: 0,
                max: 100,
                now: Math.round(storagePercentOf(value)),
                text: storageAccessibilityValue(value),
              }}
              style={[
                styles.track,
                { backgroundColor: colors.surfaceMuted, borderRadius: radii.sm },
              ]}
            >
              <View
                style={[
                  styles.fill,
                  {
                    width: `${storagePercentOf(value)}%`,
                    backgroundColor:
                      storagePercentOf(value) >= 100 ? colors.problem : colors.primary,
                    borderRadius: radii.sm,
                  },
                ]}
              />
            </View>
            <View style={[styles.row, { gap: spacing.md }]}>
              <AppText variant="footnote" color="secondary" style={styles.flex}>
                {storageLineOf(value)}
              </AppText>
              <AppText variant="footnote" color="secondary">
                {storageUsedWordsOf(value)}
              </AppText>
            </View>
          </View>
        </Card>
      )}
      {storage.status === "error" && value !== null ? (
        <Banner
          tone="offline"
          message={storage.problem ?? "Not available right now."}
          actionLabel="Try again"
          onAction={onRetry}
        />
      ) : null}
    </View>
  );
}

function LeaveSection({
  workspace,
  canLeave,
  settings,
  actions,
  report,
  onLeft,
}: {
  readonly workspace: Workspace;
  readonly canLeave: boolean;
  readonly settings: WorkspaceSettingsSnapshot;
  readonly actions: WorkspaceSettingsController;
  readonly report: Report;
  readonly onLeft: () => void;
}) {
  const { spacing } = useTheme();
  const mounted = useMounted();
  if (!canLeave) {
    return (
      <AppText variant="footnote" color="secondary">
        {ownerCannotLeaveLine}
      </AppText>
    );
  }
  const confirmLeave = () => {
    void actions.unsentCount().then((unsent) => {
      if (!mounted.current) {
        return;
      }
      const words = leaveWorkspaceConfirmation(workspace.name, unsent);
      Alert.alert(words.title, words.message, [
        { text: "Cancel", style: "cancel" },
        {
          text: words.action,
          style: "destructive",
          onPress: () => {
            const leaving = actions.leave();
            report(leaving);
            // The body may be gone once the session moved on; the screen
            // that holds `onLeft` is not.
            void leaving.then((done) => {
              if (done.ok) {
                onLeft();
              }
            });
          },
        },
      ]);
    });
  };
  return (
    <View style={{ gap: spacing.sm, paddingTop: spacing.lg }}>
      <Button
        variant="secondary"
        label="Leave workspace"
        busy={settings.busy === "leave"}
        disabled={settings.busy !== null}
        accessibilityHint={`You lose access to ${workspace.name} at once`}
        onPress={confirmLeave}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "flex-start" },
  navRow: { flexDirection: "row", alignItems: "center" },
  flex: { flex: 1 },
  track: { height: 8, overflow: "hidden" },
  fill: { height: 8 },
});

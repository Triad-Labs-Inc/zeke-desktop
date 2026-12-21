import { useRouter } from "expo-router";
import { useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { canOpenInvites } from "../src/lib/invitesModel.ts";
import { roleLabel } from "../src/lib/roleNames.ts";
import { mobileAnalytics } from "../src/platform/analytics.ts";
import { PasteCodeSheet } from "../src/screens/PasteCodeSheet.tsx";
import { WorkspaceSwitcherSheet } from "../src/screens/WorkspaceSwitcherSheet.tsx";
import {
  useAppSession,
  useCurrentWorkspace,
  useWorkspace,
} from "../src/state/AppSessionProvider.tsx";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { iconStroke, type ThemePreference } from "../src/theme/tokens.ts";
import { AppText } from "../src/ui/AppText.tsx";
import { Avatar } from "../src/ui/Avatar.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Button } from "../src/ui/Button.tsx";
import { Card } from "../src/ui/Card.tsx";
import { Disclosure } from "../src/ui/Disclosure.tsx";
import { FilterPills } from "../src/ui/FilterPills.tsx";
import { X } from "../src/ui/icons.ts";
import { RoundIconButton } from "../src/ui/RoundIconButton.tsx";
import { SwitchRow } from "../src/ui/SwitchRow.tsx";
import { useMounted } from "../src/ui/useMounted.ts";

const appearances: ReadonlyArray<{ readonly value: ThemePreference; readonly label: string }> = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

/**
 * Account & Workspace, opened from the avatar at the top right of Home,
 * DMs and the Inbox, and closed with X: the account, its workspaces and other accounts, appearance, the
 * workspace's settings, members, invites and Zeke Sync, notifications,
 * this phone's app details, diagnostics and cache, and signing out. Zeke Sync is for
 * every role: a guest connects their own Slack account to write in synced
 * channels.
 */
export default function You() {
  const router = useRouter();
  const { session, actions } = useAppSession();
  const { workspace } = useWorkspace();
  const { colors, spacing } = useTheme();
  const [switching, setSwitching] = useState(false);
  const close = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace("/home");
    }
  };
  const [pasting, setPasting] = useState(false);
  const { account, signIn } = session;
  const current = useCurrentWorkspace();
  const otherAccounts = session.accounts.filter(({ profile }) => profile.id !== account?.id);
  const rowStyle = ({ pressed }: { readonly pressed: boolean }) => [
    styles.row,
    { padding: spacing.lg, gap: spacing.md },
    pressed && { backgroundColor: colors.hover },
  ];

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { paddingHorizontal: spacing.gutter }]}>
        <RoundIconButton accessibilityLabel="Close" onPress={close}>
          <X size={18} color={colors.onSurface} strokeWidth={iconStroke.strong} />
        </RoundIconButton>
        <AppText
          variant="headline"
          accessibilityRole="header"
          align="center"
          numberOfLines={1}
          style={styles.title}
        >
          Account & Workspace
        </AppText>
        <View style={styles.spacer} />
      </View>
      <ScrollView
        contentContainerStyle={{
          paddingHorizontal: spacing.gutter,
          paddingTop: spacing.sm,
          paddingBottom: spacing.xl * 2,
          gap: spacing.lg,
        }}
      >
        {account === null ? null : (
          <Card>
            <View style={[styles.row, { padding: spacing.lg, gap: spacing.md }]}>
              <Avatar name={account.name} tintKey={account.id} size={48} shape="circle" />
              <View style={styles.text}>
                <AppText variant="headline" numberOfLines={1}>
                  {account.name}
                </AppText>
                <AppText variant="footnote" color="secondary" numberOfLines={1}>
                  {account.email}
                </AppText>
                {current === undefined ? null : (
                  <AppText variant="footnote" color="secondary" numberOfLines={1}>
                    {current.name} · {roleLabel(current.role)}
                  </AppText>
                )}
              </View>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Workspaces and accounts"
              onPress={() => setSwitching(true)}
              style={rowStyle}
            >
              <AppText style={styles.text}>Workspaces and accounts</AppText>
              <Disclosure
                {...(otherAccounts.length > 0
                  ? { detail: `${otherAccounts.length + 1} accounts` }
                  : {})}
              />
            </Pressable>
          </Card>
        )}

        {signIn.problem !== null && !pasting ? (
          <Banner
            tone="problem"
            message={signIn.problem}
            actionLabel="Dismiss"
            onAction={actions.dismissSignInProblem}
          />
        ) : null}

        <View style={{ gap: spacing.sm }}>
          <AppText variant="footnote" color="secondary">
            Appearance
          </AppText>
          <FilterPills
            accessibilityLabel="Appearance"
            inset={0}
            pills={appearances.map(({ value, label }) => ({
              key: value,
              label,
              accessibilityLabel: `Appearance: ${label}`,
              selected: session.appearance === value,
              onPress: () => {
                void actions.setAppearance(value);
              },
            }))}
          />
        </View>

        {current === undefined ? null : (
          <View style={{ gap: spacing.sm }}>
            <AppText variant="footnote" color="secondary" accessibilityRole="header">
              {current.name}
            </AppText>
            <Card>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Workspace settings"
                accessibilityHint={`Name, link previews, how long messages are kept, and storage of ${current.name}`}
                onPress={() => router.push("/workspace-settings")}
                style={rowStyle}
              >
                <AppText style={styles.text}>Workspace settings</AppText>
                <Disclosure />
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  workspace.members.length > 0 ? `Members, ${workspace.members.length}` : "Members"
                }
                accessibilityHint={`Everyone in ${current.name}`}
                onPress={() => router.push("/members")}
                style={rowStyle}
              >
                <AppText style={styles.text}>Members</AppText>
                <Disclosure
                  {...(workspace.members.length > 0
                    ? { detail: String(workspace.members.length) }
                    : {})}
                />
              </Pressable>
              {canOpenInvites(current.role) ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Invite people"
                  accessibilityHint={`Make invite links and send email invites to ${current.name}`}
                  onPress={() => router.push("/invites")}
                  style={rowStyle}
                >
                  <AppText style={styles.text}>Invite people</AppText>
                  <Disclosure />
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Zeke Sync"
                accessibilityHint={`Your Slack account, your direct messages, and channels synced with Slack in ${current.name}`}
                onPress={() => router.push("/slack-settings")}
                style={rowStyle}
              >
                <AppText style={styles.text}>Zeke Sync</AppText>
                <Disclosure detail="Slack" />
              </Pressable>
            </Card>
          </View>
        )}

        <Card>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Notifications"
            accessibilityHint="Pause notifications, choose what notifies you, and push on this phone"
            onPress={() => router.push("/notification-settings")}
            style={rowStyle}
          >
            <AppText style={styles.text}>Notifications</AppText>
            <Disclosure />
          </Pressable>
        </Card>

        <ThisPhoneSection />

        <View style={{ gap: spacing.xs }}>
          {signIn.canPasteCode ? (
            <Button
              variant="secondary"
              label="Paste sign-in code"
              onPress={() => setPasting(true)}
            />
          ) : null}
          <Button
            variant="secondary"
            label="Add another account"
            busy={signIn.status !== "idle"}
            disabled={session.signingOut}
            onPress={() => {
              void actions.signInWithGoogle();
            }}
          />
          <Button
            variant="plain"
            label="Sign out"
            busy={session.signingOut}
            onPress={() => {
              void actions.signOut();
            }}
          />
        </View>
      </ScrollView>

      <WorkspaceSwitcherSheet
        visible={switching}
        activeWorkspaceId={workspace.workspaceId}
        onClose={() => setSwitching(false)}
      />
      <PasteCodeSheet
        visible={pasting}
        busy={signIn.status === "exchanging"}
        problem={signIn.problem}
        onSubmit={(code) => {
          void actions.submitSignInCode(code).then((done) => {
            if (done) {
              setPasting(false);
            }
          });
        }}
        onClose={() => {
          setPasting(false);
          actions.dismissSignInProblem();
        }}
      />
    </SafeAreaView>
  );
}

/**
 * This phone: the app's version, build and server (never a token), the
 * choices to send diagnostics and to record session replays (only in a
 * build that can), and Clear local cache, which keeps the session, drafts,
 * messages waiting to send and those choices.
 */
function ThisPhoneSection() {
  const { session, actions } = useAppSession();
  const { spacing } = useTheme();
  const [clearing, setClearing] = useState(false);
  const [outcome, setOutcome] = useState<{
    readonly tone: "success" | "problem";
    readonly message: string;
  } | null>(null);
  const mounted = useMounted();
  const rows = actions.diagnostics();

  const clear = () => {
    setClearing(true);
    setOutcome(null);
    void actions.clearLocalCache().then((done) => {
      if (!mounted.current) {
        return;
      }
      setClearing(false);
      setOutcome(
        done.ok
          ? { tone: "success", message: "Cleared. Zeke is loading your workspace again." }
          : { tone: "problem", message: done.problem },
      );
    });
  };

  const confirmClear = () => {
    Alert.alert(
      "Clear local cache?",
      "Zeke removes the messages, channels and files it keeps on this phone and loads them again from the server. You stay signed in, and drafts and messages waiting to send stay.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Clear", style: "destructive", onPress: clear },
      ],
    );
  };

  return (
    <View style={{ gap: spacing.sm }}>
      <AppText variant="footnote" color="secondary" accessibilityRole="header">
        This phone
      </AppText>
      <Card>
        {rows.map((row) => (
          <View
            key={row.label}
            accessible
            accessibilityLabel={`${row.label}: ${row.value}`}
            style={[styles.row, { padding: spacing.lg, gap: spacing.md }]}
          >
            <AppText style={styles.text}>{row.label}</AppText>
            <AppText color="secondary" numberOfLines={1} selectable>
              {row.value}
            </AppText>
          </View>
        ))}
      </Card>
      {mobileAnalytics.available ? (
        <>
          <Card>
            <SwitchRow
              label="Send usage and crash diagnostics"
              detail="Pseudonymous: linked to a random account ID, never your name or email. Never includes messages or documents. Turning this off also stops our server from recording account activity, such as creating a channel."
              value={session.telemetryEnabled}
              onChange={(enabled) => {
                void actions.setTelemetryEnabled(enabled);
                if (enabled) {
                  mobileAnalytics.track("telemetry_preference_changed", { enabled: true });
                }
              }}
            />
            <SwitchRow
              label="Masked session replay"
              detail={`Records which screens you use, with all text, inputs and images masked. Never includes messages or documents.${
                session.telemetryEnabled ? "" : " Needs diagnostics on."
              }`}
              value={session.sessionReplayEnabled}
              disabled={!session.telemetryEnabled}
              onChange={(enabled) => {
                void actions.setSessionReplayEnabled(enabled);
              }}
            />
          </Card>
          {session.telemetrySaveProblem === null ? null : (
            <Banner
              tone="problem"
              message={session.telemetrySaveProblem}
              actionLabel="Try again"
              onAction={() => {
                void actions.retryTelemetrySave();
              }}
            />
          )}
        </>
      ) : null}
      {outcome === null ? null : (
        <Banner
          tone={outcome.tone}
          message={outcome.message}
          actionLabel="Dismiss"
          onAction={() => setOutcome(null)}
        />
      )}
      <Button
        variant="secondary"
        label="Clear local cache"
        busy={clearing}
        disabled={clearing}
        accessibilityHint="Removes what Zeke keeps on this phone and loads it again"
        onPress={confirmClear}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", minHeight: 56, gap: 12 },
  title: { flex: 1 },
  spacer: { width: 38, height: 38 },
  row: { flexDirection: "row", alignItems: "center" },
  text: { flex: 1, gap: 2 },
});

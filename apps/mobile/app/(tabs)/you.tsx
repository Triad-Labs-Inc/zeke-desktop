import { useRouter } from "expo-router";
import { useState } from "react";
import { Alert, Pressable, StyleSheet, View } from "react-native";
import { canOpenInvites } from "../../src/lib/invitesModel.ts";
import { roleLabel } from "../../src/lib/roleNames.ts";
import { PasteCodeSheet } from "../../src/screens/PasteCodeSheet.tsx";
import { WorkspaceSwitcherSheet } from "../../src/screens/WorkspaceSwitcherSheet.tsx";
import {
  useAppSession,
  useCurrentWorkspace,
  useWorkspace,
} from "../../src/state/AppSessionProvider.tsx";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import type { ThemePreference } from "../../src/theme/tokens.ts";
import { AppText } from "../../src/ui/AppText.tsx";
import { Avatar } from "../../src/ui/Avatar.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { Button } from "../../src/ui/Button.tsx";
import { Card } from "../../src/ui/Card.tsx";
import { Disclosure } from "../../src/ui/Disclosure.tsx";
import { ScreenContainer } from "../../src/ui/ScreenContainer.tsx";
import { SegmentedControl } from "../../src/ui/SegmentedControl.tsx";
import { useMounted } from "../../src/ui/useMounted.ts";

/**
 * You: the account, its workspaces and other accounts, appearance, the
 * workspace's settings, members, invites and Zeke Sync, notifications,
 * this iPhone's app details and cache, and signing out. Zeke Sync is for
 * every role: a guest connects their own Slack account to write in synced
 * channels.
 */
export default function You() {
  const router = useRouter();
  const { session, actions } = useAppSession();
  const { workspace } = useWorkspace();
  const { colors, spacing } = useTheme();
  const [switching, setSwitching] = useState(false);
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
    <ScreenContainer inTab>
      <AppText variant="title">You</AppText>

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
        <SegmentedControl<ThemePreference>
          accessibilityLabel="Appearance"
          value={session.appearance}
          onChange={(appearance) => {
            void actions.setAppearance(appearance);
          }}
          options={[
            { value: "system", label: "System" },
            { value: "light", label: "Light" },
            { value: "dark", label: "Dark" },
          ]}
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
          accessibilityHint="Pause notifications, choose what notifies you, and push on this iPhone"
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
          <Button variant="secondary" label="Paste sign-in code" onPress={() => setPasting(true)} />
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
    </ScreenContainer>
  );
}

/**
 * This iPhone: the app's version, build and server (never a token), and
 * Clear local cache, which keeps the session, drafts and messages waiting
 * to send.
 */
function ThisPhoneSection() {
  const { actions } = useAppSession();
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
      "Zeke removes the messages, channels and files it keeps on this iPhone and loads them again from the server. You stay signed in, and drafts and messages waiting to send stay.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Clear", style: "destructive", onPress: clear },
      ],
    );
  };

  return (
    <View style={{ gap: spacing.sm }}>
      <AppText variant="footnote" color="secondary" accessibilityRole="header">
        This iPhone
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
        accessibilityHint="Removes what Zeke keeps on this iPhone and loads it again"
        onPress={confirmClear}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  text: { flex: 1, gap: 2 },
});

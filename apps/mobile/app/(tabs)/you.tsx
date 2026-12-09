import { useRouter } from "expo-router";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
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
import { ScreenContainer } from "../../src/ui/ScreenContainer.tsx";
import { SegmentedControl } from "../../src/ui/SegmentedControl.tsx";

/**
 * You: the account, its workspaces and other accounts, appearance, Zeke
 * Sync, notifications, and signing out. Zeke Sync is for every role: a
 * guest connects their own Slack account to write in synced channels.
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
            <Avatar name={account.name} size={48} shape="circle" />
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
            <AppText color="secondary">
              {otherAccounts.length > 0 ? `${otherAccounts.length + 1} accounts ›` : "›"}
            </AppText>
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

      <Card>
        {current !== undefined && canOpenInvites(current.role) ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Invite people"
            accessibilityHint={`Make invite links and send email invites to ${current.name}`}
            onPress={() => router.push("/invites")}
            style={rowStyle}
          >
            <AppText style={styles.text}>Invite people</AppText>
            <AppText color="secondary">›</AppText>
          </Pressable>
        ) : null}
        {current === undefined ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Zeke Sync"
            accessibilityHint={`Your Slack account, your direct messages, and channels synced with Slack in ${current.name}`}
            onPress={() => router.push("/slack-settings")}
            style={rowStyle}
          >
            <AppText style={styles.text}>Zeke Sync</AppText>
            <AppText color="secondary">Slack ›</AppText>
          </Pressable>
        )}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Notifications"
          accessibilityHint="Pause notifications, choose what notifies you, and push on this iPhone"
          onPress={() => router.push("/notification-settings")}
          style={rowStyle}
        >
          <AppText style={styles.text}>Notifications</AppText>
          <AppText color="secondary">›</AppText>
        </Pressable>
      </Card>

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

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  text: { flex: 1, gap: 2 },
});

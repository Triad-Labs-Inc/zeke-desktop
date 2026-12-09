import { useRouter } from "expo-router";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { notificationSummary } from "../../src/lib/notificationSettingsModel.ts";
import { roleLabel } from "../../src/lib/roleNames.ts";
import { PasteCodeSheet } from "../../src/screens/PasteCodeSheet.tsx";
import { WorkspaceSwitcherSheet } from "../../src/screens/WorkspaceSwitcherSheet.tsx";
import {
  useAppSession,
  useNotificationSettings,
  usePush,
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
import { useMinuteClock } from "../../src/ui/useMinuteClock.ts";

/** You: the account, its workspaces and other accounts, notifications, appearance, and signing out. */
export default function You() {
  const router = useRouter();
  const { session, actions } = useAppSession();
  const { workspace } = useWorkspace();
  const { settings } = useNotificationSettings();
  const { push } = usePush();
  const now = useMinuteClock();
  const summary = notificationSummary(settings.settings, now);
  const pushLine =
    push.permission === "denied"
      ? "Off for this iPhone in iOS Settings"
      : push.permission === "undetermined"
        ? "Not turned on for this iPhone"
        : null;
  const { colors, spacing } = useTheme();
  const [switching, setSwitching] = useState(false);
  const [pasting, setPasting] = useState(false);
  const { account, signIn } = session;
  const current =
    session.workspaces.status === "loaded"
      ? session.workspaces.workspaces.find(({ id }) => id === workspace.workspaceId)
      : undefined;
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
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={[
            "Notifications",
            ...(summary === "Notifications" ? [] : [summary]),
            ...(pushLine === null ? [] : [pushLine]),
          ].join(", ")}
          onPress={() => router.push("/notification-settings")}
          style={rowStyle}
        >
          <View style={styles.text}>
            <AppText>Notifications</AppText>
            {summary === "Notifications" ? null : (
              <AppText variant="footnote" color="secondary" numberOfLines={1}>
                {summary}
              </AppText>
            )}
            {pushLine === null ? null : (
              <AppText variant="footnote" color="tertiaryInk" numberOfLines={1}>
                {pushLine}
              </AppText>
            )}
          </View>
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

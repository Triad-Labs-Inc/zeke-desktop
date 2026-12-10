import { useRouter } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { roleLabel } from "../src/lib/roleNames.ts";
import { PasteCodeSheet } from "../src/screens/PasteCodeSheet.tsx";
import { useAppSession } from "../src/state/AppSessionProvider.tsx";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { AppText } from "../src/ui/AppText.tsx";
import { Avatar } from "../src/ui/Avatar.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Button } from "../src/ui/Button.tsx";
import { Disclosure } from "../src/ui/Disclosure.tsx";
import { Divider } from "../src/ui/Divider.tsx";
import { ScreenContainer } from "../src/ui/ScreenContainer.tsx";

/** One tap into any of the account's workspaces, or make a new one. */
export default function WorkspacePicker() {
  const { session, actions } = useAppSession();
  const { colors, radii, spacing } = useTheme();
  const router = useRouter();
  const [pasting, setPasting] = useState(false);
  const { workspaces, account, signIn } = session;
  const signedInOthers = session.accounts.filter(
    ({ profile, signedIn }) => signedIn && profile.id !== account?.id,
  );

  const submitCode = (code: string) => {
    void actions.submitSignInCode(code).then((done) => {
      if (done) {
        setPasting(false);
      }
    });
  };

  return (
    <ScreenContainer
      footer={
        <View style={{ gap: spacing.xs }}>
          {signedInOthers.map(({ profile }) => (
            <Button
              key={profile.id}
              variant="plain"
              label={`Switch to ${profile.email}`}
              disabled={session.signingOut}
              onPress={() => {
                void actions.switchAccount(profile.id);
              }}
            />
          ))}
          {signIn.canPasteCode ? (
            <Button
              variant="secondary"
              label="Paste sign-in code"
              onPress={() => setPasting(true)}
            />
          ) : null}
          <Button
            variant="plain"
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
      }
    >
      <View style={{ gap: spacing.xs }}>
        <AppText variant="title">Choose a workspace</AppText>
        {account === null ? null : (
          <AppText color="secondary" numberOfLines={1}>
            Signed in as {account.email}
          </AppText>
        )}
      </View>

      {session.serverProblem === null ? null : (
        <Banner tone="problem" message={session.serverProblem} />
      )}

      {signIn.problem !== null && !pasting ? (
        <Banner
          tone="problem"
          message={signIn.problem}
          actionLabel="Dismiss"
          onAction={actions.dismissSignInProblem}
        />
      ) : null}

      {signIn.canPasteCode && signIn.problem === null ? (
        <Banner
          tone="info"
          message="Didn't come back to Zeke? Paste the code the browser shows, or try again."
        />
      ) : null}

      {workspaces.status === "loading" ? (
        <ActivityIndicator accessibilityLabel="Loading workspaces" color={colors.secondary} />
      ) : null}

      {workspaces.status === "failed" ||
      (workspaces.status === "loaded" && workspaces.problem !== null) ? (
        <Banner
          tone="offline"
          message={workspaces.problem ?? ""}
          actionLabel="Try again"
          onAction={() => {
            void actions.refreshWorkspaces();
          }}
        />
      ) : null}

      {workspaces.status === "loaded" && workspaces.workspaces.length > 0 ? (
        <View
          style={{
            backgroundColor: colors.surface,
            borderRadius: radii.lg,
            borderColor: colors.border,
            borderWidth: StyleSheet.hairlineWidth,
          }}
        >
          {workspaces.workspaces.map((workspace, index) => (
            <View key={workspace.id}>
              {index === 0 ? null : <Divider inset={spacing.lg + 40 + spacing.md} />}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Open ${workspace.name}`}
                onPress={() => {
                  void actions.enterWorkspace(workspace.id).then(() => router.replace("/home"));
                }}
                style={({ pressed }) => [
                  styles.row,
                  { padding: spacing.lg, gap: spacing.md },
                  pressed && { backgroundColor: colors.hover },
                ]}
              >
                <Avatar name={workspace.name} tintKey={null} />
                <View style={styles.rowText}>
                  <AppText variant="headline" numberOfLines={1}>
                    {workspace.name}
                  </AppText>
                  <AppText variant="footnote" color="secondary">
                    {roleLabel(workspace.role)}
                    {workspace.id === session.enteredWorkspaceId ? " · Last opened" : ""}
                  </AppText>
                </View>
                <Disclosure />
              </Pressable>
            </View>
          ))}
        </View>
      ) : null}

      <Button
        label="Create a workspace"
        variant="secondary"
        onPress={() => router.push("/create-workspace")}
      />

      <PasteCodeSheet
        visible={pasting}
        busy={signIn.status === "exchanging"}
        problem={signIn.problem}
        onSubmit={submitCode}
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
  rowText: { flex: 1, gap: 2 },
});

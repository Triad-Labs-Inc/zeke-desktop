import { ActivityIndicator, View } from "react-native";
import { deadInviteSentence } from "../lib/failureCopy.ts";
import { rolePhrase } from "../lib/roleNames.ts";
import { useAppSession } from "../state/AppSessionProvider.tsx";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "../ui/AppText.tsx";
import { Avatar } from "../ui/Avatar.tsx";
import { Banner } from "../ui/Banner.tsx";
import { Button } from "../ui/Button.tsx";
import { ScreenContainer } from "../ui/ScreenContainer.tsx";

/**
 * The waiting invite: what it is for, before signing in, and then joining.
 * A signed-out person signs in from here; the invite waits through the
 * browser and this screen comes back with "Join workspace".
 */
export function InviteScreen() {
  const { session, actions } = useAppSession();
  const { colors, spacing } = useTheme();
  const invite = session.pendingInvite;
  const notNow = <Button label="Not now" variant="plain" onPress={actions.dismissInvite} />;

  if (invite === null || invite.view.status === "loading") {
    return (
      <ScreenContainer centered>
        <View style={{ alignItems: "center", gap: spacing.md }}>
          <ActivityIndicator accessibilityLabel="Reading the invite" color={colors.secondary} />
          <AppText color="secondary">Reading the invite…</AppText>
        </View>
      </ScreenContainer>
    );
  }

  const { view } = invite;
  switch (view.status) {
    case "invalid":
      return (
        <ScreenContainer
          centered
          footer={<Button label="Continue" onPress={actions.dismissInvite} />}
        >
          <AppText variant="title">This invite can't be used</AppText>
          <AppText color="secondary">{deadInviteSentence}</AppText>
        </ScreenContainer>
      );
    case "unavailable":
      return (
        <ScreenContainer
          centered
          footer={
            <>
              <Button
                label="Try again"
                onPress={() => {
                  void actions.retryInvite();
                }}
              />
              {notNow}
            </>
          }
        >
          <AppText variant="title">Couldn't read the invite</AppText>
          <Banner tone="offline" message={view.problem} />
        </ScreenContainer>
      );
    case "already-member":
      return (
        <ScreenContainer
          centered
          footer={
            <Button
              label="Open workspace"
              onPress={() => {
                void actions.openInvitedWorkspace();
              }}
            />
          }
        >
          <Avatar name={view.workspace.name} size={56} />
          <AppText variant="title">You're already in {view.workspace.name}</AppText>
          <AppText color="secondary">Nothing changed: your role stays as it is.</AppText>
        </ScreenContainer>
      );
    default: {
      const signedIn = session.phase === "signed-in";
      const signingIn = session.signIn.status !== "idle";
      const problem = view.problem ?? (signedIn ? null : session.signIn.problem);
      return (
        <ScreenContainer
          centered
          footer={
            <>
              {signedIn ? (
                <Button
                  label="Join workspace"
                  busy={view.accepting}
                  onPress={() => {
                    void actions.acceptInvite();
                  }}
                />
              ) : (
                <Button
                  label="Sign in with Google to join"
                  busy={signingIn}
                  onPress={() => {
                    void actions.signInWithGoogle();
                  }}
                />
              )}
              {notNow}
            </>
          }
        >
          <Avatar name={view.preview.workspaceName} size={56} />
          <View style={{ gap: spacing.xs }}>
            <AppText color="secondary">You're invited to join</AppText>
            <AppText variant="display">{view.preview.workspaceName}</AppText>
            <AppText color="secondary">as {rolePhrase(view.preview.role)}.</AppText>
          </View>
          {signedIn && session.account !== null ? (
            <AppText variant="footnote" color="secondary">
              Joining as {session.account.email}
            </AppText>
          ) : null}
          {problem === null ? null : <Banner tone="problem" message={problem} />}
        </ScreenContainer>
      );
    }
  }
}

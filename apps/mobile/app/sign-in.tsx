import { useState } from "react";
import { View } from "react-native";
import { PasteCodeSheet } from "../src/screens/PasteCodeSheet.tsx";
import { useAppSession } from "../src/state/AppSessionProvider.tsx";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { AppText } from "../src/ui/AppText.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Button } from "../src/ui/Button.tsx";
import { ScreenContainer } from "../src/ui/ScreenContainer.tsx";
import { ZekeMark } from "../src/ui/ZekeMark.tsx";

export default function SignIn() {
  const { session, actions } = useAppSession();
  const { spacing } = useTheme();
  const [pasting, setPasting] = useState(false);
  const { signIn } = session;
  const busy = signIn.status !== "idle";

  const submitCode = (code: string) => {
    void actions.submitSignInCode(code).then((done) => {
      if (done) {
        setPasting(false);
      }
    });
  };

  return (
    <ScreenContainer
      centered
      footer={
        <>
          <Button
            label="Continue with Google"
            busy={busy}
            onPress={() => {
              void actions.signInWithGoogle();
            }}
          />
          {signIn.canPasteCode ? (
            <Button
              label="Paste sign-in code"
              variant="secondary"
              onPress={() => setPasting(true)}
            />
          ) : null}
        </>
      }
    >
      <View style={{ gap: spacing.lg }}>
        <ZekeMark />
        <View style={{ gap: spacing.sm }}>
          <AppText variant="display">Your team, in one quiet place.</AppText>
          <AppText color="secondary">
            Channels, messages and threads with the people and agents you work with. Sign in with
            the Google account you use for work.
          </AppText>
        </View>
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

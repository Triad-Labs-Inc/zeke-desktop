import { downloadPagePath } from "@zeke/shared/desktopDownloads";
import { workspaceNameMaxLength } from "@zeke/shared/workspaceNames";
import { useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useState } from "react";
import { View } from "react-native";
import { workspaceNameProblem } from "../src/lib/workspaceName.ts";
import { appConfig } from "../src/platform/appConfig.ts";
import { useAppSession } from "../src/state/AppSessionProvider.tsx";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { AppText } from "../src/ui/AppText.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Button } from "../src/ui/Button.tsx";
import { ScreenContainer } from "../src/ui/ScreenContainer.tsx";
import { TextInputField } from "../src/ui/TextInputField.tsx";

/**
 * Two steps: name the workspace, then an optional word on Zeke Sync.
 * Connecting Slack is done by an owner in the desktop app, so step 2 only
 * points there, or goes straight into #general.
 */
export default function CreateWorkspace() {
  const { session, actions } = useAppSession();
  const { spacing } = useTheme();
  const router = useRouter();
  const [step, setStep] = useState<"name" | "slack">("name");
  const [name, setName] = useState("");
  const [triedOnce, setTriedOnce] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const nameProblem = workspaceNameProblem(name);
  // Calm: an empty field is not an error until Create is tried.
  const shownNameProblem = triedOnce || name.trim() !== "" ? nameProblem : undefined;
  const hasOtherWorkspaces =
    session.workspaces.status === "loaded" && session.workspaces.workspaces.length > 0;

  const create = () => {
    setTriedOnce(true);
    if (nameProblem !== undefined || busy) {
      return;
    }
    setBusy(true);
    setProblem(null);
    void actions.createWorkspace(name).then((result) => {
      setBusy(false);
      if (result.ok) {
        setStep("slack");
      } else {
        setProblem(result.problem);
      }
    });
  };

  if (step === "slack") {
    return (
      <ScreenContainer
        footer={
          <>
            <Button label="Go to #general" onPress={() => router.replace("/home")} />
            <Button
              label="Get Zeke for Mac"
              variant="secondary"
              onPress={() => {
                void WebBrowser.openBrowserAsync(`${appConfig.serverOrigin}${downloadPagePath}`);
              }}
            />
          </>
        }
      >
        <AppText variant="caption" color="secondary" style={{ textTransform: "uppercase" }}>
          Step 2 of 2
        </AppText>
        <View style={{ gap: spacing.sm }}>
          <AppText variant="title">Bring your Slack along</AppText>
          <AppText color="secondary">
            Zeke Sync keeps channels in step with Slack, both ways, so your team can move over at
            its own pace. An owner connects it from Zeke for Mac, in Settings › Slack.
          </AppText>
          <AppText color="secondary">You can skip this and do it any time.</AppText>
        </View>
      </ScreenContainer>
    );
  }

  return (
    <ScreenContainer
      footer={
        <>
          <Button label="Create workspace" busy={busy} onPress={create} />
          {hasOtherWorkspaces ? (
            <Button label="Cancel" variant="plain" disabled={busy} onPress={() => router.back()} />
          ) : null}
        </>
      }
    >
      <AppText variant="caption" color="secondary" style={{ textTransform: "uppercase" }}>
        Step 1 of 2
      </AppText>
      <View style={{ gap: spacing.sm }}>
        <AppText variant="title">Name your workspace</AppText>
        <AppText color="secondary">
          Most teams use their company or team name, like Acme. You can change it later.
        </AppText>
      </View>
      {problem === null ? null : <Banner tone="problem" message={problem} />}
      <TextInputField
        label="Workspace name"
        value={name}
        onChangeText={setName}
        placeholder="Acme"
        maxLength={workspaceNameMaxLength}
        autoFocus
        autoCapitalize="words"
        returnKeyType="done"
        onSubmitEditing={create}
        error={shownNameProblem}
        hint={`${name.trim().length} of ${workspaceNameMaxLength}`}
      />
    </ScreenContainer>
  );
}

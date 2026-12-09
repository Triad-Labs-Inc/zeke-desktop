import { useRouter } from "expo-router";
import { StyleSheet, View } from "react-native";
import { roleLabel } from "../../src/lib/roleNames.ts";
import { useAppSession } from "../../src/state/AppSessionProvider.tsx";
import { currentWorkspaceId } from "../../src/state/j1Router.ts";
import { j1StateOf } from "../../src/state/sessionController.ts";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { AppText } from "../../src/ui/AppText.tsx";
import { Avatar } from "../../src/ui/Avatar.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { Button } from "../../src/ui/Button.tsx";
import { ScreenContainer } from "../../src/ui/ScreenContainer.tsx";

/** The workspace the person entered, with a #general welcome until channels arrive. */
export default function Home() {
  const { session, actions } = useAppSession();
  const { colors, radii, spacing } = useTheme();
  const router = useRouter();
  const workspaceId = currentWorkspaceId(j1StateOf(session));
  const workspace =
    session.workspaces.status === "loaded"
      ? session.workspaces.workspaces.find(({ id }) => id === workspaceId)
      : undefined;
  if (workspace === undefined) {
    return null;
  }
  const problem = session.workspaces.status === "loaded" ? session.workspaces.problem : null;

  return (
    <ScreenContainer
      surface="surface"
      footer={
        <Button
          label="Sign out"
          variant="plain"
          busy={session.signingOut}
          onPress={() => {
            void actions.signOut();
          }}
        />
      }
    >
      <View style={[styles.header, { gap: spacing.md }]}>
        <Avatar name={workspace.name} />
        <View style={styles.headerText}>
          <AppText variant="headline" numberOfLines={1}>
            {workspace.name}
          </AppText>
          <AppText variant="footnote" color="secondary">
            {roleLabel(workspace.role)}
          </AppText>
        </View>
        <Button
          label="Switch"
          variant="secondary"
          onPress={() => router.push("/workspace-picker")}
        />
      </View>
      {problem === null ? null : <Banner tone="offline" message={problem} />}
      <View
        style={{
          backgroundColor: colors.threadTint,
          borderRadius: radii.lg,
          padding: spacing.xl,
          gap: spacing.sm,
        }}
      >
        <AppText variant="title">
          <AppText variant="title" color="tertiaryInk">
            #
          </AppText>{" "}
          general
        </AppText>
        <AppText color="secondary">
          Welcome to {workspace.name}. This is where everyone in the workspace talks.
        </AppText>
      </View>
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center" },
  headerText: { flex: 1, gap: 2 },
});

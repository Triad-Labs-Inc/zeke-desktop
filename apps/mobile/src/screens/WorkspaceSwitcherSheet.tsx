import { useRouter } from "expo-router";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { roleLabel } from "../lib/roleNames.ts";
import { useAppSession } from "../state/AppSessionProvider.tsx";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Avatar } from "../ui/Avatar.tsx";
import { Banner } from "../ui/Banner.tsx";
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { Check } from "../ui/icons.ts";
import { Sheet } from "../ui/Sheet.tsx";
import { PasteCodeSheet } from "./PasteCodeSheet.tsx";

/**
 * Workspaces and accounts in one place, from Home's header and the You
 * tab: one tap into another workspace of the account, or another signed-in
 * account; add an account; sign out.
 */
export function WorkspaceSwitcherSheet({
  visible,
  activeWorkspaceId,
  onClose,
}: {
  readonly visible: boolean;
  readonly activeWorkspaceId: string | null;
  readonly onClose: () => void;
}) {
  const { session, actions } = useAppSession();
  const { colors, spacing } = useTheme();
  const router = useRouter();
  const [pasting, setPasting] = useState(false);
  const { account, signIn } = session;
  const workspaces = session.workspaces.status === "loaded" ? session.workspaces.workspaces : [];
  const others = session.accounts.filter(({ profile }) => profile.id !== account?.id);
  const rowStyle = ({ pressed }: { readonly pressed: boolean }) => [
    styles.row,
    { padding: spacing.md, gap: spacing.md },
    pressed && { backgroundColor: colors.hover },
  ];

  return (
    <Sheet visible={visible} title="Workspaces" onClose={onClose}>
      {account === null ? null : (
        <AppText variant="footnote" color="secondary" numberOfLines={1}>
          {account.email}
        </AppText>
      )}
      {workspaces.length === 0 ? null : (
        <Card inset={spacing.md + 36 + spacing.md}>
          {workspaces.map((workspace) => (
            <Pressable
              key={workspace.id}
              accessibilityRole="button"
              accessibilityLabel={`Open ${workspace.name}`}
              accessibilityState={{ selected: workspace.id === activeWorkspaceId }}
              onPress={() => {
                void actions.enterWorkspace(workspace.id);
                onClose();
              }}
              style={rowStyle}
            >
              <Avatar name={workspace.name} tintKey={null} size={36} />
              <View style={styles.text}>
                <AppText variant="callout" numberOfLines={1}>
                  {workspace.name}
                </AppText>
                <AppText variant="footnote" color="secondary">
                  {roleLabel(workspace.role)}
                </AppText>
              </View>
              {workspace.id === activeWorkspaceId ? (
                <Check size={18} color={colors.tertiaryInk} strokeWidth={iconStroke.active} />
              ) : null}
            </Pressable>
          ))}
        </Card>
      )}
      <Button
        label="Create a workspace"
        variant="secondary"
        onPress={() => {
          onClose();
          router.push("/create-workspace");
        }}
      />

      {others.length === 0 ? null : (
        <View style={{ gap: spacing.sm }}>
          <AppText variant="footnote" color="secondary">
            Other accounts
          </AppText>
          <Card inset={spacing.md + 36 + spacing.md}>
            {others.map(({ profile, signedIn }) => (
              <Pressable
                key={profile.id}
                accessibilityRole="button"
                accessibilityLabel={`Switch to ${profile.email}`}
                disabled={session.signingOut}
                onPress={() => {
                  if (signedIn) {
                    void actions.switchAccount(profile.id);
                    onClose();
                  } else {
                    void actions.signInWithGoogle();
                  }
                }}
                style={rowStyle}
              >
                <Avatar name={profile.name} tintKey={profile.id} size={36} shape="circle" />
                <View style={styles.text}>
                  <AppText variant="callout" numberOfLines={1}>
                    {profile.name}
                  </AppText>
                  <AppText variant="footnote" color="secondary" numberOfLines={1}>
                    {signedIn ? profile.email : `${profile.email} · Sign in again`}
                  </AppText>
                </View>
              </Pressable>
            ))}
          </Card>
        </View>
      )}

      {signIn.problem !== null && !pasting ? (
        <Banner
          tone="problem"
          message={signIn.problem}
          actionLabel="Dismiss"
          onAction={actions.dismissSignInProblem}
        />
      ) : null}
      {signIn.canPasteCode ? (
        <Button variant="secondary" label="Paste sign-in code" onPress={() => setPasting(true)} />
      ) : null}
      <View style={{ gap: spacing.xs }}>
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

      <PasteCodeSheet
        visible={pasting}
        busy={signIn.status === "exchanging"}
        problem={signIn.problem}
        onSubmit={(code) => {
          void actions.submitSignInCode(code).then((done) => {
            if (done) {
              setPasting(false);
              onClose();
            }
          });
        }}
        onClose={() => {
          setPasting(false);
          actions.dismissSignInProblem();
        }}
      />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  text: { flex: 1, gap: 2 },
});

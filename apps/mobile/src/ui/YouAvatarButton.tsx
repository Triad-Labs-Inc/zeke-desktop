import { useRouter } from "expo-router";
import { Pressable, StyleSheet, View } from "react-native";
import { useAppSession, useWorkspacePart } from "../state/AppSessionProvider.tsx";
import { liveStatusPart } from "../state/workspaceParts.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { Avatar } from "./Avatar.tsx";

const size = 38;

/**
 * The person's own tinted initial at the top right of Home, DMs and the
 * Inbox, with the green dot while the workspace is live. It opens Account
 * & Workspace.
 */
export function YouAvatarButton() {
  const router = useRouter();
  const { colors } = useTheme();
  const { session } = useAppSession();
  const { liveStatus } = useWorkspacePart(liveStatusPart);
  const account = session.account;
  const online = liveStatus === "connected";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={online ? "Account and workspace, online" : "Account and workspace"}
      onPress={() => router.push("/you")}
      hitSlop={4}
      style={({ pressed }) => [styles.box, { opacity: pressed ? 0.7 : 1 }]}
    >
      <Avatar
        name={account?.name ?? "?"}
        tintKey={account?.id ?? null}
        size={size}
        shape="circle"
      />
      {online ? (
        <View
          style={[styles.dot, { backgroundColor: colors.online, borderColor: colors.surfacePaper }]}
        />
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  box: { width: size, height: size },
  dot: {
    position: "absolute",
    top: -1,
    right: -1,
    width: 12,
    height: 12,
    borderRadius: 6,
    borderWidth: 2,
  },
});

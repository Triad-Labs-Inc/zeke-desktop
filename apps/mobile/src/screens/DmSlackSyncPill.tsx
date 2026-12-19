import { Alert, Pressable, StyleSheet } from "react-native";
import type { SlackDmLinkUpdated } from "../lib/wire.ts";
import type { ActionResult } from "../state/workspaceController.ts";
import { SlackMark } from "../ui/SlackMark.tsx";

/**
 * Interactive Slack sync pill for a DM conversation header on iOS.
 * Opens a native confirmation alert to stop or resume Slack sync on this DM
 * without affecting global DM sync or other DMs.
 */
export function DmSlackSyncPill({
  synced,
  outbound,
  canStop,
  stopped,
  onStop,
  onResume,
  onDone,
}: {
  readonly synced: boolean;
  readonly outbound: boolean;
  readonly canStop: boolean;
  readonly stopped: boolean;
  readonly onStop: () => Promise<ActionResult<SlackDmLinkUpdated>>;
  readonly onResume: () => Promise<ActionResult<SlackDmLinkUpdated>>;
  readonly onDone: (result: ActionResult<SlackDmLinkUpdated>) => void;
}) {
  const inboundOnly = synced && !outbound && canStop;
  const stoppedShared = synced && !canStop && stopped;

  const openAlert = () => {
    if (canStop) {
      const title = inboundOnly ? "Receiving from Slack" : "Synced with Slack";
      const message = inboundOnly
        ? "Messages from Slack still arrive here, but replies stay in Zeke until everyone turns on Slack DM sync. Past messages stay in Zeke if you stop."
        : "Messages here mirror both ways with Slack. Past messages stay in Zeke if you stop.";
      Alert.alert(title, message, [
        { text: "Cancel", style: "cancel" },
        {
          text: "Stop syncing with Slack",
          style: "destructive",
          onPress: () => {
            void onStop().then(onDone);
          },
        },
      ]);
      return;
    }
    if (stopped) {
      const title = stoppedShared ? "Slack sync stopped for you" : "Slack sync stopped";
      const message = stoppedShared
        ? "You stopped syncing this DM. Another person still syncs it from Slack."
        : "Past messages stay in Zeke. Resume to sync new messages with Slack again.";
      Alert.alert(title, message, [
        { text: "Cancel", style: "cancel" },
        {
          text: "Resume Slack sync",
          onPress: () => {
            void onResume().then(onDone);
          },
        },
      ]);
    }
  };

  if (!canStop && !stopped) {
    if (!synced) {
      return null;
    }
    return (
      <SlackMark
        size={14}
        accessibilityLabel={outbound ? "Synced with Slack" : "Receiving from Slack"}
      />
    );
  }

  const accessibilityLabel = canStop
    ? inboundOnly
      ? "Receiving from Slack, stop syncing"
      : "Synced with Slack, options"
    : stoppedShared
      ? "Slack sync stopped for you, resume"
      : "Slack sync stopped, resume";

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      hitSlop={10}
      onPress={openAlert}
      style={({ pressed }) => [styles.button, pressed ? styles.pressed : null]}
    >
      <SlackMark size={14} muted={!canStop} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    alignItems: "center",
    justifyContent: "center",
    padding: 2,
  },
  pressed: { opacity: 0.6 },
});

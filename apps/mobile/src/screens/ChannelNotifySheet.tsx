import {
  type ChannelNotify,
  channelNotifyLabels,
  channelNotifyValues,
} from "@zeke/shared/notifySettings";
import { useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import type { ActionResult } from "../state/workspaceController.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "../ui/AppText.tsx";
import { Banner } from "../ui/Banner.tsx";
import { Card } from "../ui/Card.tsx";
import { Sheet } from "../ui/Sheet.tsx";

/** What each choice means, under its label. */
const channelNotifyHints: Readonly<Record<ChannelNotify, string>> = {
  usual: "Follow your account's setting in You › Notifications.",
  all: "Notify me about every new message here.",
  mentions: "Notify me only when someone mentions me here.",
  nothing: "No notifications. Muted in your sidebar, and only mentions mark it.",
};

/**
 * A channel's or conversation's own notification setting, which wins over
 * the account's either way ("My usual setting" follows it). Saved on the
 * server for every device of the account.
 */
export function ChannelNotifySheet({
  visible,
  title,
  setting,
  onSelect,
  onClose,
}: {
  readonly visible: boolean;
  /** "#design", or a conversation's title. */
  readonly title: string;
  readonly setting: ChannelNotify;
  readonly onSelect: (setting: ChannelNotify) => Promise<ActionResult<ChannelNotify>>;
  readonly onClose: () => void;
}) {
  const { colors, spacing } = useTheme();
  const [saving, setSaving] = useState<ChannelNotify | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const choose = (next: ChannelNotify) => {
    if (saving !== null || next === setting) {
      return;
    }
    setSaving(next);
    setProblem(null);
    void onSelect(next).then((done) => {
      setSaving(null);
      if (done.ok) {
        onClose();
      } else {
        setProblem(done.problem);
      }
    });
  };

  return (
    <Sheet
      visible={visible}
      title="Notifications"
      onClose={onClose}
      onShow={() => setProblem(null)}
    >
      <AppText variant="footnote" color="secondary">
        {`Notify me about ${title}`}
      </AppText>
      {problem === null ? null : (
        <Banner
          tone="problem"
          message={problem}
          actionLabel="Dismiss"
          onAction={() => setProblem(null)}
        />
      )}
      <Card inset={spacing.lg}>
        {channelNotifyValues.map((value) => {
          const selected = value === setting;
          return (
            <Pressable
              key={value}
              accessibilityRole="radio"
              accessibilityLabel={channelNotifyLabels[value]}
              accessibilityHint={channelNotifyHints[value]}
              accessibilityState={{ checked: selected, busy: saving === value }}
              disabled={saving !== null}
              onPress={() => choose(value)}
              style={({ pressed }) => [
                styles.row,
                {
                  padding: spacing.lg,
                  gap: spacing.md,
                  backgroundColor: pressed ? colors.hover : "transparent",
                },
              ]}
            >
              <View style={[styles.text, { gap: 2 }]}>
                <AppText style={selected ? styles.strong : null}>
                  {channelNotifyLabels[value]}
                </AppText>
                <AppText variant="footnote" color="secondary">
                  {channelNotifyHints[value]}
                </AppText>
              </View>
              <View style={styles.mark}>
                {saving === value ? (
                  <ActivityIndicator color={colors.secondary} />
                ) : selected ? (
                  <AppText variant="headline" color="tertiaryInk">
                    ✓
                  </AppText>
                ) : null}
              </View>
            </Pressable>
          );
        })}
      </Card>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  text: { flex: 1 },
  mark: { width: 24, alignItems: "center" },
  strong: { fontWeight: "600" },
});

import {
  type ChannelNotify,
  channelNotifyLabels,
  channelNotifyValues,
} from "@zeke/shared/notifySettings";
import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "../ui/AppText.tsx";
import { CheckMark } from "../ui/CheckMark.tsx";
import { CompactSheet } from "../ui/CompactSheet.tsx";
import { Divider } from "../ui/Divider.tsx";

/** What each choice means, under its name. */
const channelNotifyDetails: Readonly<Record<ChannelNotify, string>> = {
  usual: "Follows your account's Notifications setting.",
  all: "Every new message here.",
  mentions: "Only when someone mentions you here.",
  nothing: "No notifications. It shows quietly in your list, with mentions still counted.",
};

/**
 * A channel's or conversation's own notification setting, from its
 * header's options: the account's usual, every message, mentions only, or
 * nothing (muted). It wins over the account's setting for this place alone.
 */
export function ChannelNotifySheet({
  visible,
  placeName,
  setting,
  onChange,
  onClose,
}: {
  readonly visible: boolean;
  /** "#design", or a conversation's title. */
  readonly placeName: string;
  readonly setting: ChannelNotify;
  readonly onChange: (setting: ChannelNotify) => void;
  readonly onClose: () => void;
}) {
  const { colors, spacing } = useTheme();
  return (
    <CompactSheet
      visible={visible}
      title="Notifications"
      subtitle={`For ${placeName} only, on every device.`}
      onClose={onClose}
    >
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel={`Notifications for ${placeName}`}
        style={[styles.list, { borderColor: colors.border }]}
      >
        {channelNotifyValues.map((choice, index) => {
          const selected = choice === setting;
          return (
            <View key={choice}>
              {index === 0 ? null : <Divider inset={spacing.lg} />}
              <Pressable
                accessibilityRole="radio"
                accessibilityLabel={channelNotifyLabels[choice]}
                accessibilityHint={channelNotifyDetails[choice]}
                accessibilityState={{ checked: selected, selected }}
                onPress={() => onChange(choice)}
                style={({ pressed }) => [
                  styles.row,
                  {
                    paddingHorizontal: spacing.lg,
                    paddingVertical: spacing.md,
                    gap: spacing.md,
                  },
                  pressed && { backgroundColor: colors.hover },
                ]}
              >
                <View style={styles.text}>
                  <AppText>{channelNotifyLabels[choice]}</AppText>
                  <AppText variant="footnote" color="secondary">
                    {channelNotifyDetails[choice]}
                  </AppText>
                </View>
                <CheckMark checked={selected} />
              </Pressable>
            </View>
          );
        })}
      </View>
    </CompactSheet>
  );
}

const styles = StyleSheet.create({
  list: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center", minHeight: 52 },
  text: { flex: 1, gap: 2 },
});

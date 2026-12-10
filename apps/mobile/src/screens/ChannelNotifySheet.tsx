import {
  type ChannelNotify,
  channelNotifyLabels,
  channelNotifyValues,
} from "@zeke/shared/notifySettings";
import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Card } from "../ui/Card.tsx";
import { Check } from "../ui/icons.ts";
import { Sheet } from "../ui/Sheet.tsx";

/** What each choice means, under its name. */
const channelNotifyDetails: Readonly<Record<ChannelNotify, string>> = {
  usual: "Follows your account's Notifications setting.",
  all: "Every new message here.",
  mentions: "Only when someone mentions you here.",
  nothing: "No notifications. It shows quietly in your list, with mentions still counted.",
};

/**
 * A channel's or conversation's own notification setting, from its
 * header: the account's usual, every message, mentions only, or nothing
 * (muted). It wins over the account's setting for this place alone.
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
    <Sheet visible={visible} title="Notifications" onClose={onClose}>
      <AppText variant="footnote" color="secondary">
        {`For ${placeName} only, on every device.`}
      </AppText>
      <View accessibilityRole="radiogroup" accessibilityLabel={`Notifications for ${placeName}`}>
        <Card inset={spacing.lg}>
          {channelNotifyValues.map((choice) => {
            const selected = choice === setting;
            return (
              <Pressable
                key={choice}
                accessibilityRole="radio"
                accessibilityLabel={channelNotifyLabels[choice]}
                accessibilityHint={channelNotifyDetails[choice]}
                accessibilityState={{ checked: selected, selected }}
                onPress={() => onChange(choice)}
                style={({ pressed }) => [
                  styles.row,
                  { padding: spacing.lg, gap: spacing.md },
                  pressed && { backgroundColor: colors.hover },
                ]}
              >
                <View style={styles.text}>
                  <AppText>{channelNotifyLabels[choice]}</AppText>
                  <AppText variant="footnote" color="secondary">
                    {channelNotifyDetails[choice]}
                  </AppText>
                </View>
                {selected ? (
                  <Check size={18} color={colors.tertiaryInk} strokeWidth={iconStroke.active} />
                ) : null}
              </Pressable>
            );
          })}
        </Card>
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", minHeight: 52 },
  text: { flex: 1, gap: 2 },
});

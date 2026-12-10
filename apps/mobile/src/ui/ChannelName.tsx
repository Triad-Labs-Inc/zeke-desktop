import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke, type TextVariant } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";
import { Lock } from "./icons.ts";

/**
 * A channel's name as a title or line shows it: `#general` for a public
 * one, a lock and the name for a private one. VoiceOver reads "private"
 * where the lock is drawn.
 */
export function ChannelName({
  name,
  isPrivate,
  variant = "body",
  color = "onSurface",
  numberOfLines = 1,
}: {
  readonly name: string;
  readonly isPrivate: boolean;
  readonly variant?: TextVariant;
  readonly color?: "onSurface" | "secondary";
  readonly numberOfLines?: number;
}) {
  const { colors, typography, spacing } = useTheme();
  if (!isPrivate) {
    return (
      <AppText variant={variant} color={color} numberOfLines={numberOfLines} style={styles.shrink}>
        {`#${name}`}
      </AppText>
    );
  }
  const { fontSize, lineHeight } = typography[variant];
  return (
    <View
      accessible
      accessibilityLabel={`${name}, private`}
      style={[styles.row, styles.shrink, { gap: spacing.xs }]}
    >
      <View style={[styles.lock, { height: lineHeight }]}>
        <Lock
          size={Math.round(fontSize * 0.85)}
          color={colors[color]}
          strokeWidth={iconStroke.regular}
        />
      </View>
      <AppText variant={variant} color={color} numberOfLines={numberOfLines} style={styles.shrink}>
        {name}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "flex-start" },
  lock: { justifyContent: "center" },
  shrink: { flexShrink: 1 },
});

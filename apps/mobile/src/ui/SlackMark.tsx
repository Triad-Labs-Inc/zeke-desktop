import { StyleSheet } from "react-native";
import Svg, { G, Path } from "react-native-svg";

/**
 * Slack's official four-colour mark, drawn as Zeke Desktop draws it
 * (`apps/desktop/src/renderer/components/slack-mark.tsx`). The colours are
 * Slack's own, not theme tokens. Decorative unless `accessibilityLabel` is
 * given (when a surrounding button or row does not already name Slack).
 */
export function SlackMark({
  size = 13,
  muted = false,
  accessibilityLabel,
}: {
  readonly size?: number;
  /** Dimmed when Slack sync for a DM is paused. */
  readonly muted?: boolean;
  readonly accessibilityLabel?: string;
}) {
  const a11y =
    accessibilityLabel === undefined
      ? {
          accessibilityElementsHidden: true,
          importantForAccessibility: "no-hide-descendants" as const,
        }
      : {
          accessible: true,
          accessibilityRole: "image" as const,
          accessibilityLabel,
        };
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 2447.6 2452.5"
      style={muted ? styles.muted : undefined}
      {...a11y}
    >
      <G clipRule="evenodd" fillRule="evenodd">
        <Path
          fill="#36c5f0"
          d="m897.4 0c-135.3.1-244.8 109.9-244.7 245.2-.1 135.3 109.5 245.1 244.8 245.2h244.8v-245.1c.1-135.3-109.5-245.1-244.9-245.3.1 0 .1 0 0 0m0 654h-652.6c-135.3.1-244.9 109.9-244.8 245.2-.2 135.3 109.4 245.1 244.7 245.3h652.7c135.3-.1 244.9-109.9 244.8-245.2.1-135.4-109.5-245.2-244.8-245.3z"
        />
        <Path
          fill="#2eb67d"
          d="m2447.6 899.2c.1-135.3-109.5-245.1-244.8-245.2-135.3.1-244.9 109.9-244.8 245.2v245.3h244.8c135.3-.1 244.9-109.9 244.8-245.3zm-652.7 0v-654c.1-135.2-109.4-245-244.7-245.2-135.3.1-244.9 109.9-244.8 245.2v654c-.2 135.3 109.4 245.1 244.7 245.3 135.3-.1 244.9-109.9 244.8-245.3z"
        />
        <Path
          fill="#ecb22e"
          d="m1550.1 2452.5c135.3-.1 244.9-109.9 244.8-245.2.1-135.3-109.5-245.1-244.8-245.2h-244.8v245.2c-.1 135.2 109.5 245 244.8 245.2zm0-654.1h652.7c135.3-.1 244.9-109.9 244.8-245.2.2-135.3-109.4-245.1-244.7-245.3h-652.7c-135.3.1-244.9 109.9-244.8 245.2-.1 135.4 109.4 245.2 244.7 245.3z"
        />
        <Path
          fill="#e01e5a"
          d="m0 1553.2c-.1 135.3 109.5 245.1 244.8 245.2 135.3-.1 244.9-109.9 244.8-245.2v-245.2h-244.8c-135.3.1-244.9 109.9-244.8 245.2zm652.7 0v654c-.2 135.3 109.4 245.1 244.7 245.3 135.3-.1 244.9-109.9 244.8-245.2v-653.9c.2-135.3-109.4-245.1-244.7-245.3-135.4 0-244.9 109.8-244.8 245.1 0 0 0 .1 0 0"
        />
      </G>
    </Svg>
  );
}

const styles = StyleSheet.create({
  muted: { opacity: 0.45 },
});

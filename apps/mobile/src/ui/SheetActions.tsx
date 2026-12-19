import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";
import { Divider } from "./Divider.tsx";
import type { Icon } from "./icons.ts";

/** One action of a compact sheet: an icon (or any leading view), its words, and what it does. */
export interface SheetAction {
  readonly key: string;
  readonly label: string;
  readonly onPress: () => void;
  readonly Glyph?: Icon;
  /** Drawn in place of `Glyph`, such as a kind's tile. */
  readonly leading?: ReactNode;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly hint?: string;
}

/**
 * A compact sheet's actions as one rounded card of rows, as a message's
 * actions show them (`MessageActionSheet.tsx`): each 52 points tall with a
 * hairline between, the destructive ones in red.
 */
export function SheetActions({ actions }: { readonly actions: ReadonlyArray<SheetAction> }) {
  const { colors, spacing } = useTheme();
  if (actions.length === 0) {
    return null;
  }
  return (
    <View style={[styles.list, { borderColor: colors.border }]}>
      {actions.map((action, index) => {
        const destructive = action.destructive === true;
        const disabled = action.disabled === true;
        return (
          <View key={action.key}>
            {index === 0 ? null : <Divider inset={52} />}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={action.label}
              accessibilityState={{ disabled }}
              {...(action.hint === undefined ? {} : { accessibilityHint: action.hint })}
              disabled={disabled}
              onPress={action.onPress}
              style={({ pressed }) => [
                styles.item,
                {
                  paddingHorizontal: spacing.lg,
                  gap: spacing.md,
                  backgroundColor: pressed ? colors.hover : "transparent",
                  opacity: disabled ? 0.45 : 1,
                },
              ]}
            >
              {action.leading ??
                (action.Glyph === undefined ? null : (
                  <action.Glyph
                    size={20}
                    color={destructive ? colors.problem : colors.secondary}
                    strokeWidth={iconStroke.regular}
                  />
                ))}
              <AppText color={destructive ? "problem" : "onSurface"} style={styles.label}>
                {action.label}
              </AppText>
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  item: { flexDirection: "row", alignItems: "center", minHeight: 52 },
  label: { flex: 1 },
});

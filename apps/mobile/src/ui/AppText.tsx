import type { ReactNode } from "react";
import { type StyleProp, Text, type TextStyle } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { platformFontFamilies } from "../theme/fonts.ts";
import type { ColorTokens, TextVariant } from "../theme/tokens.ts";

/** Text in one of the type scale's styles and one of the theme's colors. */
export function AppText({
  variant = "body",
  color = "onSurface",
  align,
  numberOfLines,
  maxFontSizeMultiplier,
  selectable,
  accessibilityRole,
  style,
  children,
}: {
  readonly variant?: TextVariant;
  readonly color?: keyof ColorTokens;
  readonly align?: TextStyle["textAlign"];
  readonly numberOfLines?: number;
  /** Caps how far iOS text size scales this text, for labels in rows of fixed size. */
  readonly maxFontSizeMultiplier?: number;
  readonly selectable?: boolean;
  /** `header` for a screen's or a section's title, so VoiceOver can jump between them. */
  readonly accessibilityRole?: "header";
  readonly style?: StyleProp<TextStyle>;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  const family = variant === "display" ? platformFontFamilies.display : platformFontFamilies.sans;
  return (
    <Text
      {...(numberOfLines === undefined ? {} : { numberOfLines })}
      {...(maxFontSizeMultiplier === undefined ? {} : { maxFontSizeMultiplier })}
      {...(selectable === undefined ? {} : { selectable })}
      {...(accessibilityRole === undefined ? {} : { accessibilityRole })}
      style={[
        theme.typography[variant],
        { color: theme.colors[color] },
        family === undefined ? null : { fontFamily: family },
        align === undefined ? null : { textAlign: align },
        style,
      ]}
    >
      {children}
    </Text>
  );
}

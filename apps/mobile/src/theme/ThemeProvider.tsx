import { createContext, type ReactNode, useContext, useMemo } from "react";
import { useColorScheme } from "react-native";
import { resolveScheme, type Theme, themeFor, type ThemePreference } from "./tokens.ts";

const ThemeContext = createContext<Theme>(themeFor("light"));

/** Gives screens the Warm Paper tokens for the scheme iOS shows, or the one chosen. */
export function ThemeProvider({
  preference = "system",
  children,
}: {
  readonly preference?: ThemePreference;
  readonly children: ReactNode;
}) {
  const system = useColorScheme();
  const scheme = resolveScheme(preference, system === "dark" ? "dark" : "light");
  const theme = useMemo(() => themeFor(scheme), [scheme]);
  return <ThemeContext value={theme}>{children}</ThemeContext>;
}

export const useTheme = () => useContext(ThemeContext);

/**
 * Warm Paper tokens from the Zeke iOS Paper `00 Design system`, for light and
 * dark. Screens read them from `useTheme()`, never as literals, so both modes
 * follow automatically.
 */

export interface ColorTokens {
  readonly surface: string;
  readonly surfacePaper: string;
  readonly surfaceMuted: string;
  readonly border: string;
  /** An edge that must be found by itself, as Zeke Desktop's `--control-border`. */
  readonly controlBorder: string;
  readonly onSurface: string;
  readonly secondary: string;
  /** Ink for a control that cannot be used now, such as Comment with nothing selected. */
  readonly disabled: string;
  readonly primary: string;
  readonly primaryForeground: string;
  readonly tertiary: string;
  readonly tertiaryInk: string;
  readonly mention: string;
  readonly highlight: string;
  readonly threadTint: string;
  readonly added: string;
  readonly online: string;
  readonly addedSurface: string;
  readonly removed: string;
  readonly problem: string;
  readonly removedSurface: string;
  /** The rule under a red notice on `removedSurface` (Paper M22). */
  readonly removedBorder: string;
  /** Over a screen behind a modal (Paper M17, M21). */
  readonly scrim: string;
  readonly hover: string;
  readonly selected: string;
  readonly toggleOff: string;
  /** A doc's page: white in light, the canvas ground in dark, so a page never sits on a lifted card. */
  readonly docCanvas: string;
  /** A slides file's mark and its soft tile. */
  readonly slides: string;
  readonly slidesSurface: string;
  /** A sheets file's mark and its soft tile. */
  readonly sheets: string;
  readonly sheetsSurface: string;
  /** A whiteboard's mark and its soft tile. */
  readonly whiteboard: string;
  readonly whiteboardSurface: string;
  /** The slate `EXT` pill on a row shared with another company. */
  readonly externalInk: string;
  readonly externalSurface: string;
  /** The floating dock and its detached buttons, a touch see-through over the list. */
  readonly dockSurface: string;
}

export const lightColors: ColorTokens = {
  surface: "#FFFFFF",
  surfacePaper: "#F7F6F3",
  surfaceMuted: "#F1F1EF",
  border: "#E9E9E7",
  controlBorder: "#82807B",
  onSurface: "#37352F",
  secondary: "#72716E",
  disabled: "#B5B4B0",
  primary: "#37352F",
  primaryForeground: "#FFFFFF",
  tertiary: "#C2603F",
  tertiaryInk: "#9C4A2E",
  mention: "#9C4A2E",
  highlight: "#FDECC8",
  threadTint: "#FBF4E2",
  added: "#2F7D4F",
  online: "#2F7D4F",
  addedSurface: "#E9F4EC",
  removed: "#B4412F",
  problem: "#B4412F",
  removedSurface: "#FBEBE7",
  removedBorder: "#F1D3CB",
  scrim: "#00000052",
  hover: "#F1F0ED",
  selected: "#E9E9E7",
  toggleOff: "#D7D6D2",
  docCanvas: "#FFFFFF",
  slides: "#C2603F",
  slidesSurface: "rgba(194, 96, 63, 0.14)",
  sheets: "#6E8B6A",
  sheetsSurface: "rgba(110, 139, 106, 0.14)",
  whiteboard: "#8A6A1F",
  whiteboardSurface: "#FBEDC8",
  externalInk: "#4B5E82",
  externalSurface: "#E5ECF7",
  dockSurface: "rgba(255, 255, 255, 0.94)",
};

/**
 * Dark mode lifts what sits on the canvas: the ground (`surfacePaper`) is
 * the deepest tone, and cards, the dock, the composer and pills
 * (`surface`) sit one step lighter, so elevation reads the same way as in
 * light mode.
 */
export const darkColors: ColorTokens = {
  surface: "#22211F",
  surfacePaper: "#191816",
  surfaceMuted: "#2A2927",
  border: "#2E2C2A",
  controlBorder: "#827E78",
  onSurface: "#F2F1EF",
  secondary: "#A39F9A",
  disabled: "#6F6D69",
  primary: "#F2F1EF",
  primaryForeground: "#191816",
  tertiary: "#E08B6B",
  tertiaryInk: "#E08B6B",
  mention: "#E08B6B",
  highlight: "#3A3524",
  threadTint: "#3A3524",
  added: "#4CC38A",
  online: "#4CC38A",
  addedSurface: "#1E3228",
  removed: "#F0705C",
  problem: "#F0705C",
  removedSurface: "#36201D",
  removedBorder: "#4A2B26",
  scrim: "#0000008F",
  hover: "#2A2927",
  selected: "#34312F",
  toggleOff: "#4A4744",
  docCanvas: "#191816",
  slides: "#D9795A",
  slidesSurface: "rgba(217, 121, 90, 0.16)",
  sheets: "#8FAE8A",
  sheetsSurface: "rgba(143, 174, 138, 0.16)",
  whiteboard: "#D9B45A",
  whiteboardSurface: "rgba(217, 180, 90, 0.18)",
  externalInk: "#9CB0D4",
  externalSurface: "#252C3A",
  dockSurface: "rgba(34, 33, 31, 0.94)",
};

/**
 * The six tints behind a person's initial, the same as Zeke Desktop's
 * `--avatar-1` to `--avatar-6` (`apps/desktop/src/renderer/styles.css`), so a
 * teammate has one colour on the phone and the Mac (`ui/avatarTint.ts`).
 */
export const lightAvatarTints = [
  "#E8D2C9",
  "#C9D3E8",
  "#D9D4C7",
  "#CBDBCC",
  "#D9CFE6",
  "#C7DDDB",
] as const;

export const darkAvatarTints = [
  "#7A5546",
  "#47567A",
  "#645C48",
  "#4A6149",
  "#5F4F78",
  "#3F625F",
] as const;

export type AvatarTints = typeof lightAvatarTints | typeof darkAvatarTints;

/**
 * Lucide stroke widths: every icon; a stronger one for a selected tab, Back
 * and check marks; the small disclosure chevrons, heavier so they stay crisp
 * at 12 to 14 points; and the tick inside a filled checkbox (Paper
 * `Polish · iOS Nav, Threads & Browse`).
 */
export const iconStroke = {
  regular: 1.75,
  strong: 1.85,
  chevron: 2,
  smallChevron: 2.25,
  checkbox: 2.5,
} as const;

/**
 * The Zeke mark's width on the launch screen and the splash that follows it
 * (`splashScreen` in `app.config.ts`, `app/index.tsx`), so the hand-over
 * shows no jump.
 */
export const splashMarkSize = 68;

export const radii = { sm: 6, md: 8, lg: 10 } as const;

/** `gutter` is the calm shell's side margin: Home, DMs, Inbox, Search and the dock. */
export const spacing = { xs: 4, sm: 8, md: 12, lg: 16, gutter: 20, xl: 24 } as const;

/**
 * Font families. `undefined` resolves to iOS system SF Pro; `Menlo` is the
 * built-in iOS monospace fallback until bundled brand fonts are loaded.
 */
export const fontFamilies = {
  sans: undefined,
  display: undefined,
  mono: "Menlo",
} as const;

export interface TextStyleToken {
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly fontWeight: "400" | "500" | "600" | "700";
  readonly letterSpacing?: number;
}

/** The type scale, in points, sized for iOS's default Dynamic Type setting. */
export const typography = {
  display: { fontSize: 28, lineHeight: 34, fontWeight: "700", letterSpacing: -0.4 },
  title: { fontSize: 22, lineHeight: 28, fontWeight: "600", letterSpacing: -0.2 },
  headline: { fontSize: 17, lineHeight: 22, fontWeight: "600" },
  body: { fontSize: 16, lineHeight: 22, fontWeight: "400" },
  callout: { fontSize: 15, lineHeight: 20, fontWeight: "500" },
  footnote: { fontSize: 13, lineHeight: 18, fontWeight: "400" },
  caption: { fontSize: 12, lineHeight: 16, fontWeight: "500", letterSpacing: 0.2 },
  /** A section's heading on Home, set in capitals. */
  label: { fontSize: 11, lineHeight: 16, fontWeight: "600", letterSpacing: 0.66 },
} as const satisfies Record<string, TextStyleToken>;

export type TextVariant = keyof typeof typography;

export type ColorScheme = "light" | "dark";

/** What the person chose in the app; `system` follows iOS. */
export type ThemePreference = "system" | ColorScheme;

export interface Theme {
  readonly scheme: ColorScheme;
  readonly colors: ColorTokens;
  readonly avatarTints: AvatarTints;
  readonly radii: typeof radii;
  readonly spacing: typeof spacing;
  readonly typography: typeof typography;
}

export const themeFor = (scheme: ColorScheme): Theme => ({
  scheme,
  colors: scheme === "dark" ? darkColors : lightColors,
  avatarTints: scheme === "dark" ? darkAvatarTints : lightAvatarTints,
  radii,
  spacing,
  typography,
});

/** The scheme to show for `preference` while iOS shows `system`. */
export const resolveScheme = (
  preference: ThemePreference,
  system: ColorScheme | null | undefined,
): ColorScheme => (preference === "system" ? (system === "dark" ? "dark" : "light") : preference);

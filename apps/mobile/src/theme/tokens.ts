/**
 * The app's colours for light and dark, from the Paper `Design system — B2`:
 * cool greys, ink buttons and one steel blue. Screens read them from `useTheme()`, never as
 * literals, so both modes follow automatically. A value the design does not
 * define is marked derived.
 */

export interface ColorTokens {
  /** A card, a field or a pill on the page. */
  readonly surface: string;
  /** The page, a doc's included: the launch screen has it too (`app.config.ts`). */
  readonly surfacePaper: string;
  readonly surfaceMuted: string;
  /** What floats over the page: the dock, menus, prompts and pickers. */
  readonly popover: string;
  /** What is under the finger or chosen on `popover`, where `hover` would not show. */
  readonly popoverSelected: string;
  readonly popoverBorder: string;
  /** `secondary` on what floats: it has to read on `popoverSelected` too. */
  readonly popoverSecondary: string;
  readonly border: string;
  /** The edge of a field or a secondary button, stronger than a card's. */
  readonly borderStrong: string;
  /** An edge that must be found by itself, as Zeke Desktop's `--control-border`. */
  readonly controlBorder: string;
  readonly onSurface: string;
  readonly secondary: string;
  /** Ink for a control that cannot be used now, such as Comment with nothing selected. */
  readonly disabled: string;
  /** Ink: what a press does, as a fill, or as words with an edge or a fill. */
  readonly action: string;
  readonly onAction: string;
  /** Steel blue: a link, a button that is only words, the field in focus, the cell or slide selected. */
  readonly link: string;
  /** Behind what is the person's own or marked: their reaction, a commented text. */
  readonly actionSoft: string;
  /** Unread counts and dots, and a filter that is on: ink. */
  readonly badge: string;
  readonly onBadge: string;
  /** Behind a mention; the person's own is a step stronger. Its words are `onSurface`. */
  readonly mentionChip: string;
  readonly mentionChipYou: string;
  /** Behind the words a search found. */
  readonly findMark: string;
  /** Behind a pinned message, and a notice, whose words are ink. */
  readonly notice: string;
  readonly added: string;
  readonly addedSurface: string;
  /** The dot of someone online. Too light for words, which use `added`. */
  readonly online: string;
  readonly removed: string;
  readonly problem: string;
  readonly removedSurface: string;
  /** The rule under a red notice on `removedSurface` (Paper M22). */
  readonly removedBorder: string;
  /** Words on the solid fill behind a swiped row: `removed`, or `secondary`. */
  readonly onSwipe: string;
  /** Over a screen behind a modal (Paper M17, M21). */
  readonly scrim: string;
  readonly hover: string;
  readonly selected: string;
  /** A segmented control's track, and its chosen part. */
  readonly inset: string;
  readonly insetChosen: string;
  /** A slides file's mark and its soft tile. */
  readonly slides: string;
  readonly slidesSurface: string;
  /** A sheets file's mark and its soft tile. */
  readonly sheets: string;
  readonly sheetsSurface: string;
  /** A whiteboard's mark and its soft tile. */
  readonly whiteboard: string;
  readonly whiteboardSurface: string;
  /** The floating dock and its detached buttons: `popover`, a touch see-through over the list. */
  readonly dockSurface: string;
}

export const lightColors: ColorTokens = {
  surface: "#FCFCFD",
  surfacePaper: "#FFFFFF",
  surfaceMuted: "#EDEEF2",
  popover: "#FFFFFF",
  popoverSelected: "#E4E6EC",
  popoverBorder: "#E3E5EA",
  popoverSecondary: "#5F636E",
  border: "#E3E5EA",
  borderStrong: "#C5C8D0",
  controlBorder: "#767A86",
  onSurface: "#1F2024",
  secondary: "#5F636E",
  disabled: "#A9ADB8", // derived
  action: "#1F2024",
  onAction: "#FFFFFF",
  link: "#416181",
  actionSoft: "#EDEEF2",
  badge: "#1F2024",
  onBadge: "#FFFFFF",
  mentionChip: "#ECEEF2",
  mentionChipYou: "#DDE1EA", // derived
  findMark: "#DDE1EA", // derived
  notice: "#EDEEF2",
  added: "#1F6A3F",
  addedSurface: "#E6F2EB",
  online: "#2F9E5B",
  removed: "#B12F3B",
  problem: "#B12F3B",
  removedSurface: "#FAEBED",
  removedBorder: "#F1D0D4", // derived
  onSwipe: "#FFFFFF",
  scrim: "#00000052",
  hover: "#EFEFF3",
  selected: "#E4E6EC",
  inset: "#E9EBF0",
  insetChosen: "#FFFFFF",
  slides: "#6A5A9C",
  slidesSurface: "#ECE9F5",
  sheets: "#1F6A3F",
  sheetsSurface: "#E6F2EB",
  whiteboard: "#2C7078",
  whiteboardSurface: "#E2F0F1",
  dockSurface: "rgba(255, 255, 255, 0.94)",
};

/**
 * Dark mode lifts what sits on the canvas: the ground (`surfacePaper`) is
 * the deepest tone, cards and the composer (`surface`) sit one step lighter,
 * and what floats (`popover`) one more, so elevation reads the same way as in
 * light mode.
 */
export const darkColors: ColorTokens = {
  surface: "#1C1D21",
  surfacePaper: "#151619",
  surfaceMuted: "#24262C",
  popover: "#24262C",
  popoverSelected: "#353740",
  popoverBorder: "#41444E",
  popoverSecondary: "#A9ACB6",
  border: "#2B2D34",
  borderStrong: "#41444E",
  controlBorder: "#80848F",
  onSurface: "#ECEDEF",
  secondary: "#9699A3",
  disabled: "#62656F", // derived
  action: "#ECEDEF",
  onAction: "#151619",
  link: "#9DBDDD",
  actionSoft: "#2B2E36",
  badge: "#ECEDEF",
  onBadge: "#151619",
  mentionChip: "#353740",
  mentionChipYou: "#41444E", // derived
  findMark: "#41444E", // derived
  notice: "#24262C",
  added: "#86E0AA",
  addedSurface: "#1E3329",
  online: "#4CC47E",
  removed: "#F28B92",
  problem: "#F28B92",
  removedSurface: "#3A2328",
  removedBorder: "#4F3036", // derived
  onSwipe: "#151619",
  scrim: "#0000008F",
  hover: "#26282F",
  selected: "#2B2E36",
  inset: "#141518",
  insetChosen: "#2B2E36",
  slides: "#B3A6E0",
  slidesSurface: "#2E2B3D",
  sheets: "#86E0AA",
  sheetsSurface: "#1E3329",
  whiteboard: "#82C4CB",
  whiteboardSurface: "#20343A",
  dockSurface: "rgba(36, 38, 44, 0.94)",
};

/**
 * The six tints behind a person's initial, the same as Zeke Desktop's
 * `--avatar-1` to `--avatar-6` (`apps/desktop/src/renderer/styles.css`), so a
 * teammate has one colour on the phone and the Mac (`ui/avatarTint.ts`).
 */
export const lightAvatarTints = [
  "#E1D9D7",
  "#DCE2EC",
  "#E4DAE4",
  "#D6E4DC",
  "#D8DCF0",
  "#D3E4E6",
] as const;

export const darkAvatarTints = [
  "#564642",
  "#364359",
  "#51414F",
  "#344B3F",
  "#3F445C",
  "#2F4B50",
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

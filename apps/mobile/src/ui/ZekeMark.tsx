import Svg, { Circle, Rect } from "react-native-svg";
import { useTheme } from "../theme/ThemeProvider.tsx";

/**
 * The Zeke logo, "Two of us": a person (the solid circle) and an agent (the
 * open clay ring) on a rounded tile, drawn as Zeke Desktop draws it
 * (`apps/desktop/src/renderer/components/zeke-mark.tsx`): the ink tile in
 * light mode, the paper tile in dark. The colours are the logo's own, not
 * theme tokens, so a theme never recolours the logo. The launch screen's
 * `assets/splash-icon-*.png` are the same drawing.
 */
const ink = "#37352F";
const paper = "#F7F6F3";
const clay = "#C2603F";

export function ZekeMark({ size = 56 }: { readonly size?: number }) {
  const { scheme } = useTheme();
  const tile = scheme === "dark" ? paper : ink;
  const person = scheme === "dark" ? ink : paper;
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      accessible
      accessibilityRole="image"
      accessibilityLabel="Zeke"
    >
      <Rect width="100" height="100" rx="22.6" fill={tile} />
      <Circle cx="42" cy="57" r="18" fill={person} />
      <Circle cx="63" cy="38" r="12" fill="none" stroke={clay} strokeWidth="7" />
    </Svg>
  );
}

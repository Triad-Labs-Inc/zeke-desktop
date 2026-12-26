import Svg, { Circle, Rect } from "react-native-svg";
import { useTheme } from "../theme/ThemeProvider.tsx";

const graphite = "#1F2024";
const white = "#FFFFFF";
const clay = "#C2603F";

/**
 * The Zeke logo, "Two of us": a person (the solid circle) and an agent (the
 * open clay ring) on a rounded tile, drawn as Zeke Desktop draws it
 * (`apps/desktop/src/renderer/components/zeke-mark.tsx`): the graphite tile
 * in light mode, the white tile in dark. The colours are the logo's own, not
 * theme tokens, so a theme never recolours the logo. The launch screen's
 * `assets/splash-icon-*.png` are the same drawing.
 */
export function ZekeMark({ size = 56 }: { readonly size?: number }) {
  const { scheme } = useTheme();
  const tile = scheme === "dark" ? white : graphite;
  const person = scheme === "dark" ? graphite : white;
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

import type { DocKind } from "@zeke/shared/docRules";
import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { FileText, type Icon, Presentation, StickyNote, Table2 } from "./icons.ts";

const kindGlyphs: Readonly<Record<DocKind, Icon>> = {
  doc: FileText,
  slides: Presentation,
  sheets: Table2,
  whiteboard: StickyNote,
};

/**
 * A document's kind as a rounded tile, 36 points square: a doc in neutral
 * ink, a deck in violet, a sheet in green, a whiteboard in teal, each on its own
 * soft ground. The row it sits in says the title, so the tile is hidden from VoiceOver.
 */
export function KindTile({ kind, size = 36 }: { readonly kind: DocKind; readonly size?: number }) {
  const { colors } = useTheme();
  const glyph = Math.round(size * 0.5);
  const [ink, ground] =
    kind === "slides"
      ? [colors.slides, colors.slidesSurface]
      : kind === "sheets"
        ? [colors.sheets, colors.sheetsSurface]
        : kind === "whiteboard"
          ? [colors.whiteboard, colors.whiteboardSurface]
          : [colors.secondary, colors.surfaceMuted];
  const Glyph = kindGlyphs[kind];
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.tile,
        { width: size, height: size, borderRadius: size * (10 / 36), backgroundColor: ground },
      ]}
    >
      <Glyph size={glyph} color={ink} strokeWidth={iconStroke.regular} />
    </View>
  );
}

const styles = StyleSheet.create({
  tile: { alignItems: "center", justifyContent: "center" },
});

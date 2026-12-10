import type { HighlightSegment } from "@zeke/shared/searchQuery";
import { StyleSheet, Text } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import type { TextVariant } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";

/** Each piece with its offset in the whole text, which names it: pieces never overlap. */
const piecesOf = (segments: ReadonlyArray<HighlightSegment>) => {
  let offset = 0;
  return segments.map((segment) => {
    const start = offset;
    offset += segment.text.length;
    return { ...segment, start };
  });
};

/**
 * Plain text in pieces (`highlightSegments`), the pieces the search words
 * matched marked with the highlight color, as the desktop's `<mark>`.
 */
export function HighlightedText({
  segments,
  variant = "body",
  numberOfLines,
}: {
  readonly segments: ReadonlyArray<HighlightSegment>;
  readonly variant?: TextVariant;
  readonly numberOfLines?: number;
}) {
  const { colors } = useTheme();
  const pieces = piecesOf(segments);
  return (
    <AppText variant={variant} {...(numberOfLines === undefined ? {} : { numberOfLines })}>
      {pieces.map((piece) =>
        piece.matched ? (
          <Text key={piece.start} style={[styles.matched, { backgroundColor: colors.highlight }]}>
            {piece.text}
          </Text>
        ) : (
          <Text key={piece.start}>{piece.text}</Text>
        ),
      )}
    </AppText>
  );
}

const styles = StyleSheet.create({ matched: { fontWeight: "600" } });

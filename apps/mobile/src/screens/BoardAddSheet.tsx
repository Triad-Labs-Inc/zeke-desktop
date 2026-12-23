import type { BoardCardNames } from "@zeke/board-editor/cardContents";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import type { Doc } from "../lib/wire.ts";
import {
  type BoardCardResult,
  type BoardCardResults,
  type BoardCardSearch,
  createBoardCardSearch,
} from "../state/boardCardSearch.ts";
import type { BoardCardServices } from "../state/docServices.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { MessageSquare } from "../ui/icons.ts";
import { KindTile } from "../ui/KindTile.tsx";
import { SearchField } from "../ui/SearchField.tsx";
import { Sheet } from "../ui/Sheet.tsx";

interface Sources {
  readonly services: BoardCardServices;
  readonly docs: ReadonlyArray<Doc>;
  readonly names: BoardCardNames;
}

/** Finds a doc, deck, sheet or message to put on a whiteboard. */
export function BoardAddSheet({
  visible,
  onClose,
  onPick,
  ...sources
}: Sources & {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly onPick: (target: WhiteboardCardTarget) => void;
}) {
  return (
    <Sheet
      visible={visible}
      title="Add from Zeke"
      onClose={onClose}
      leading={{ label: "Cancel", onPress: onClose }}
      trailing={null}
    >
      {visible ? <CardSearch {...sources} onPick={onPick} /> : null}
    </Sheet>
  );
}

function CardSearch({
  services,
  docs,
  names,
  onPick,
}: Sources & { readonly onPick: (target: WhiteboardCardTarget) => void }) {
  const { colors, spacing } = useTheme();
  const [text, setText] = useState("");
  const [found, setFound] = useState<BoardCardResults | null>(null);
  const latest = useRef({ docs, names });
  useEffect(() => {
    latest.current = { docs, names };
  }, [docs, names]);
  const search = useRef<BoardCardSearch | null>(null);
  useEffect(() => {
    const made = createBoardCardSearch({
      services,
      docs: () => latest.current.docs,
      names: () => latest.current.names,
      onResults: setFound,
      setTimer: (run, millis) => {
        const timer = setTimeout(run, millis);
        return () => clearTimeout(timer);
      },
    });
    search.current = made;
    made.search("");
    return () => made.stop();
  }, [services]);
  const results = found?.results ?? [];
  return (
    <View style={{ gap: spacing.md }}>
      <SearchField
        label="Search docs, slides, sheets and messages"
        value={text}
        onChange={(next) => {
          setText(next);
          search.current?.search(next);
        }}
      />
      {found?.problem == null ? null : (
        <View accessibilityRole="alert">
          <AppText variant="footnote" color="problem">
            {found.problem}
          </AppText>
        </View>
      )}
      <View>
        {results.map((result) => (
          <ResultRow key={result.key} result={result} onPress={() => onPick(result.target)} />
        ))}
      </View>
      {found?.searching === true ? (
        <ActivityIndicator accessibilityLabel="Searching" color={colors.secondary} />
      ) : results.length === 0 && found !== null && found.problem === null ? (
        <AppText color="secondary" align="center">
          {text.trim() === "" ? "Docs, slides and sheets you can open show here." : "Nothing found"}
        </AppText>
      ) : null}
    </View>
  );
}

function ResultRow({
  result: { kind, title, detail },
  onPress,
}: {
  readonly result: BoardCardResult;
  readonly onPress: () => void;
}) {
  const { colors, spacing } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${detail}`}
      accessibilityHint="Puts it on the whiteboard"
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        { gap: spacing.md, backgroundColor: pressed ? colors.hover : "transparent" },
      ]}
    >
      {kind === "message" ? (
        <View style={[styles.tile, { backgroundColor: colors.surfaceMuted }]}>
          <MessageSquare size={18} color={colors.secondary} strokeWidth={iconStroke.regular} />
        </View>
      ) : (
        <KindTile kind={kind} />
      )}
      <View style={styles.words}>
        <AppText numberOfLines={kind === "message" ? 2 : 1}>{title}</AppText>
        <AppText variant="footnote" color="secondary" numberOfLines={1}>
          {detail}
        </AppText>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", minHeight: 60, paddingVertical: 8 },
  tile: { width: 36, height: 36, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  words: { flex: 1, minWidth: 0 },
});

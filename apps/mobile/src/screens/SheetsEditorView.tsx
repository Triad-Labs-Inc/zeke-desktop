import {
  applyWorkbookPatchOpsToYDoc,
  readWorkbookCommentAnchors,
  readWorkbookFromYDoc,
} from "@zeke/doc-format/workbookEditing";
import { docPresenceColorOf } from "@zeke/shared/docPresence";
import type { StudioSheetPatchOp } from "@zeke/shared/studioSheets";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  FlatList,
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  StyleSheet,
  TextInput,
  type TextInputInstance,
  View,
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { commentsButtonLabel } from "../lib/docCommentsModel.ts";
import { docTitleOf } from "../lib/docsListModel.ts";
import { calculateWorkbook } from "../lib/mobileSheetsFormulas.ts";
import {
  activeSheetOf,
  addSheetOp,
  type CellLook,
  cellAddress,
  cellLookOf,
  columnLabel,
  columnWidthOf,
  commentCellsOf,
  formulaBarText,
  gridSizeOf,
  type RemoteCell,
  remoteCellsOf,
  selectionSummary,
  setCellOp,
  valueAt,
} from "../lib/mobileSheetsModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { fontFamilies, iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Banner } from "../ui/Banner.tsx";
import { CompactSheet } from "../ui/CompactSheet.tsx";
import { Check, Ellipsis, MessageSquare, Pencil, Plus } from "../ui/icons.ts";
import { RoundIconButton } from "../ui/RoundIconButton.tsx";
import { SheetActions } from "../ui/SheetActions.tsx";
import { DocCommentsSheet } from "./DocCommentsSheet.tsx";
import type { DocCommentFocus } from "./DocEditorView.tsx";
import { DocGoneView } from "./DocGoneView.tsx";
import { askToRename, StudioDocHeader, useStudioDocLink } from "./StudioDocChrome.tsx";

const rowHeight = 32;
const rowHeaderWidth = 44;
const headerHeight = 26;

/** The selected cell, 1-based. */
interface Selection {
  readonly row: number;
  readonly col: number;
}

/**
 * A workbook on the phone: its active sheet as a grid with the column
 * letters and row numbers kept in view (and a frozen first row kept under
 * the letters), the `fx` bar for the selected cell's formula or value,
 * a quiet summary of what it calculates to, the sheet tabs, and the
 * others' selected cells in their colors.
 *
 * Values are worked out on the phone (`mobileSheetsFormulas.ts`), from
 * the inputs the doc holds. An editor's change is one sheet operation
 * written into the copy (`applyWorkbookPatchOpsToYDoc`) in one Yjs
 * transaction, so it syncs live, and waits on the phone while offline.
 */
export function SheetsEditorView({
  docId,
  commentFocus,
}: {
  readonly docId: string;
  readonly commentFocus?: DocCommentFocus | undefined;
}) {
  const { colors, spacing, radii } = useTheme();
  const insets = useSafeAreaInsets();
  const { link, view, commentsView, people } = useStudioDocLink(docId, "sheets");
  const [sheetId, setSheetId] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection>({ row: 1, col: 1 });
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const afterOptions = useRef<(() => void) | null>(null);
  const formulaInput = useRef<TextInputInstance>(null);
  const header = useRef<ScrollViewInstance>(null);
  const numbers = useRef<FlatList<number>>(null);

  const { copy } = view;
  const workbook = useMemo(() => readWorkbookFromYDoc(copy.ydoc), [copy]);
  const anchors = useMemo(() => readWorkbookCommentAnchors(copy.ydoc), [copy]);
  const values = useMemo(() => calculateWorkbook(workbook), [workbook]);
  const sheet = activeSheetOf(workbook, sheetId);
  const activeId = sheet?.sheetId ?? null;
  const size = useMemo(() => gridSizeOf(sheet), [sheet]);
  const columns = useMemo(
    () =>
      Array.from({ length: size.cols }, (_, at) => ({
        col: at + 1,
        width: columnWidthOf(sheet, at + 1),
      })),
    [size.cols, sheet],
  );
  const gridWidth = columns.reduce((sum, column) => sum + column.width, 0);
  const frozenRow = (sheet?.frozenRows ?? 0) >= 1;
  const rows = useMemo(
    () =>
      Array.from({ length: size.rows - (frozenRow ? 1 : 0) }, (_, at) => at + (frozenRow ? 2 : 1)),
    [size.rows, frozenRow],
  );
  const openIds = useMemo(
    () =>
      new Set(
        commentsView.comments
          .filter((comment) => comment.resolvedAt === null)
          .map((comment) => comment.id),
      ),
    [commentsView.comments],
  );
  const commented = useMemo(
    () =>
      activeId === null || !commentsView.enabled
        ? new Map<string, ReadonlyArray<string>>()
        : commentCellsOf(anchors, activeId, openIds),
    [anchors, activeId, openIds, commentsView.enabled],
  );
  const remote = useMemo(
    () =>
      activeId === null
        ? new Map<string, RemoteCell>()
        : remoteCellsOf(view.cursors.values(), activeId),
    [view.cursors, activeId],
  );

  const address = cellAddress(selection.row, selection.col);
  const cell = sheet?.cells[address];
  const value = activeId === null ? undefined : valueAt(values, activeId, address);
  const summary = selectionSummary(cell, value);
  const barText = draft ?? formulaBarText(cell);

  // The others see the selected cell, and what is typed into it.
  useEffect(() => {
    if (activeId === null) return;
    link.setPlace({
      kind: "cells",
      cells: {
        sheetId: activeId,
        startRow: selection.row,
        startCol: selection.col,
        endRow: selection.row,
        endCol: selection.col,
        editing: draft,
      },
    });
  }, [link, activeId, selection, draft]);

  // The comment an Inbox item or a notification asked for opens once per tap.
  useEffect(() => {
    if (commentFocus !== undefined) link.comments.focusComment(commentFocus.commentId);
  }, [link, commentFocus]);

  if (view.gone !== null) {
    return (
      <DocGoneView
        gone={view.gone}
        kind="sheets"
        rescue={view.rescue}
        onSave={() => {
          void link.saveCopy();
        }}
        onClose={() => {
          void link.closeGone();
        }}
      />
    );
  }

  /** Writes one operation into the copy; says why when it could not. */
  const apply = (op: StudioSheetPatchOp) => {
    const result = link.edit((ydoc) => applyWorkbookPatchOpsToYDoc(ydoc, [op]));
    if (result === undefined) {
      setProblem("You can only view this workbook now.");
      return false;
    }
    setProblem(result.ok ? null : result.message);
    return result.ok;
  };

  /** Sends what the bar holds to the selected cell, when it changed. */
  const commit = () => {
    if (draft === null || activeId === null) return;
    const typed = draft;
    setDraft(null);
    if (typed !== formulaBarText(cell)) apply(setCellOp(activeId, address, typed));
  };

  const select = (row: number, col: number) => {
    if (draft !== null) commit();
    if (row === selection.row && col === selection.col) {
      const ids = commented.get(cellAddress(row, col));
      const first = ids?.[0];
      if (first !== undefined) {
        link.comments.selectFromDoc(first);
      } else if (view.canEdit) {
        formulaInput.current?.focus();
      }
      return;
    }
    setSelection({ row, col });
  };

  const fromOptions = (then: () => void) => {
    afterOptions.current = then;
    setOptionsOpen(false);
  };

  const addSheet = () => {
    const op = addSheetOp(workbook);
    if (apply(op)) {
      if (draft !== null) setDraft(null);
      setSheetId(op.sheetId ?? null);
      setSelection({ row: 1, col: 1 });
    }
  };

  const title = view.title;

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <StudioDocHeader
        title={title}
        subtitle={sheet?.name ?? (view.opened ? "No sheets" : "Opening…")}
        link={link}
        {...(view.canEdit ? { onTitlePress: () => askToRename(link, title, "sheet") } : {})}
      >
        {commentsView.enabled ? (
          <RoundIconButton
            accessibilityLabel={commentsButtonLabel(commentsView.openCount)}
            onPress={link.comments.openSheet}
          >
            <MessageSquare size={18} color={colors.onSurface} strokeWidth={iconStroke.strong} />
          </RoundIconButton>
        ) : null}
        <RoundIconButton
          accessibilityLabel="Workbook options"
          accessibilityHint="Rename, and adding a sheet"
          onPress={() => setOptionsOpen(true)}
        >
          <Ellipsis size={18} color={colors.onSurface} strokeWidth={iconStroke.strong} />
        </RoundIconButton>
      </StudioDocHeader>

      {problem === null ? null : (
        <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.sm }}>
          <Banner
            tone="problem"
            message={problem}
            actionLabel="Dismiss"
            onAction={() => setProblem(null)}
          />
        </View>
      )}

      <View
        style={[
          styles.bar,
          {
            marginHorizontal: spacing.lg,
            marginTop: spacing.sm,
            borderRadius: radii.lg,
            borderColor: colors.border,
            backgroundColor: colors.surface,
            gap: spacing.sm,
          },
        ]}
      >
        <View style={[styles.cellPill, { backgroundColor: colors.sheetsSurface }]}>
          <AppText
            variant="footnote"
            style={[styles.mono, styles.strong, { color: colors.sheets }]}
          >
            {address}
          </AppText>
        </View>
        <AppText variant="footnote" color="secondary" style={[styles.mono, styles.italic]}>
          fx
        </AppText>
        <TextInput
          ref={formulaInput}
          accessibilityLabel={`${address}, formula or value`}
          value={barText}
          editable={view.canEdit && activeId !== null}
          onChangeText={setDraft}
          onFocus={() => setDraft(formulaBarText(cell))}
          onSubmitEditing={commit}
          onBlur={commit}
          returnKeyType="done"
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={view.canEdit ? "Type a value or =formula" : ""}
          placeholderTextColor={colors.secondary}
          style={[styles.barInput, styles.mono, { color: colors.onSurface }]}
        />
        {draft === null ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Save cell"
            hitSlop={8}
            onPress={commit}
          >
            <Check size={18} color={colors.sheets} strokeWidth={iconStroke.strong} />
          </Pressable>
        )}
      </View>
      <View style={[styles.summary, { paddingHorizontal: spacing.lg + 4 }]}>
        <AppText variant="caption" color="secondary" numberOfLines={1} style={styles.mono}>
          {summary ?? " "}
        </AppText>
      </View>

      {sheet === undefined ? (
        <View style={[styles.fill, styles.center, { padding: spacing.xl, gap: spacing.md }]}>
          <AppText color="secondary" align="center">
            {view.opened && view.synced ? "This workbook has no sheets yet." : "Opening workbook…"}
          </AppText>
          {view.canEdit && view.synced ? (
            <Pressable
              accessibilityRole="button"
              onPress={addSheet}
              style={[styles.tab, { backgroundColor: colors.sheetsSurface }]}
            >
              <AppText style={[styles.strong, { color: colors.sheets }]}>Add a sheet</AppText>
            </Pressable>
          ) : null}
        </View>
      ) : (
        <View
          style={[
            styles.fill,
            { borderTopColor: colors.border, borderTopWidth: StyleSheet.hairlineWidth },
          ]}
        >
          {/* The column letters, and a frozen first row, kept in view and moved with the grid. */}
          <View style={styles.row}>
            <View style={{ width: rowHeaderWidth }}>
              <View
                style={[
                  styles.corner,
                  {
                    height: headerHeight,
                    backgroundColor: colors.surfaceMuted,
                    borderColor: colors.border,
                  },
                ]}
              />
              {frozenRow ? <RowNumber row={1} selected={selection.row === 1} /> : null}
            </View>
            <ScrollView
              ref={header}
              horizontal
              scrollEnabled={false}
              showsHorizontalScrollIndicator={false}
            >
              <View>
                <View style={[styles.row, { height: headerHeight }]}>
                  {columns.map(({ col, width }) => (
                    <View
                      key={col}
                      style={[
                        styles.headerCell,
                        {
                          width,
                          backgroundColor:
                            col === selection.col ? colors.sheetsSurface : colors.surfaceMuted,
                          borderColor: colors.border,
                        },
                      ]}
                    >
                      <AppText
                        variant="caption"
                        color={col === selection.col ? "sheets" : "secondary"}
                      >
                        {columnLabel(col)}
                      </AppText>
                    </View>
                  ))}
                </View>
                {frozenRow ? (
                  <GridRow
                    row={1}
                    columns={columns}
                    looks={columns.map(({ col }) => {
                      const at = cellAddress(1, col);
                      return cellLookOf(sheet.cells[at], valueAt(values, sheet.sheetId, at));
                    })}
                    frozen
                    selectedCol={selection.row === 1 ? selection.col : null}
                    commented={commented}
                    remote={remote}
                    onSelect={select}
                  />
                ) : null}
              </View>
            </ScrollView>
          </View>
          <View style={[styles.row, styles.fill]}>
            <FlatList
              ref={numbers}
              data={rows}
              keyExtractor={(row) => String(row)}
              scrollEnabled={false}
              showsVerticalScrollIndicator={false}
              style={{ width: rowHeaderWidth, flexGrow: 0 }}
              getItemLayout={(_, at) => ({ length: rowHeight, offset: rowHeight * at, index: at })}
              windowSize={15}
              renderItem={({ item }) => <RowNumber row={item} selected={selection.row === item} />}
            />
            <ScrollView
              horizontal
              bounces={false}
              scrollEventThrottle={16}
              onScroll={(event) =>
                header.current?.scrollTo({ x: event.nativeEvent.contentOffset.x, animated: false })
              }
              keyboardShouldPersistTaps="handled"
            >
              <FlatList
                data={rows}
                keyExtractor={(row) => String(row)}
                style={{ width: gridWidth }}
                getItemLayout={(_, at) => ({
                  length: rowHeight,
                  offset: rowHeight * at,
                  index: at,
                })}
                windowSize={15}
                initialNumToRender={30}
                scrollEventThrottle={16}
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={{ paddingBottom: insets.bottom + 72 }}
                onScroll={(event) =>
                  numbers.current?.scrollToOffset({
                    offset: event.nativeEvent.contentOffset.y,
                    animated: false,
                  })
                }
                renderItem={({ item: row }) => (
                  <GridRow
                    row={row}
                    columns={columns}
                    looks={columns.map(({ col }) => {
                      const at = cellAddress(row, col);
                      return cellLookOf(sheet.cells[at], valueAt(values, sheet.sheetId, at));
                    })}
                    frozen={false}
                    selectedCol={selection.row === row ? selection.col : null}
                    commented={commented}
                    remote={remote}
                    onSelect={select}
                  />
                )}
              />
            </ScrollView>
          </View>
        </View>
      )}

      {workbook.sheets.length === 0 ? null : (
        <View
          style={[
            styles.tabs,
            {
              borderTopColor: colors.border,
              backgroundColor: colors.surface,
              paddingBottom: Math.max(insets.bottom, spacing.sm),
            },
          ]}
        >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{
              paddingHorizontal: spacing.lg,
              paddingTop: spacing.sm,
              gap: spacing.sm,
            }}
          >
            {workbook.sheets.map((each) => {
              const active = each.sheetId === activeId;
              return (
                <Pressable
                  key={each.sheetId}
                  accessibilityRole="tab"
                  accessibilityLabel={each.name}
                  accessibilityState={{ selected: active }}
                  hitSlop={6}
                  onPress={() => {
                    if (draft !== null) commit();
                    setSheetId(each.sheetId);
                    setSelection({ row: 1, col: 1 });
                  }}
                  style={[
                    styles.tab,
                    {
                      backgroundColor: active ? colors.sheetsSurface : "transparent",
                      borderColor: active ? colors.sheets : colors.border,
                    },
                  ]}
                >
                  <AppText
                    variant="footnote"
                    numberOfLines={1}
                    style={[styles.strong, { color: active ? colors.sheets : colors.secondary }]}
                  >
                    {each.name}
                  </AppText>
                </Pressable>
              );
            })}
            {view.canEdit ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Add sheet"
                hitSlop={6}
                onPress={addSheet}
                style={[styles.tab, { borderColor: colors.border }]}
              >
                <Plus size={16} color={colors.secondary} strokeWidth={iconStroke.regular} />
              </Pressable>
            ) : null}
          </ScrollView>
        </View>
      )}

      <CompactSheet
        visible={optionsOpen}
        title={docTitleOf(title)}
        {...(sheet === undefined ? {} : { subtitle: sheet.name })}
        onClose={() => setOptionsOpen(false)}
        onDismiss={() => {
          const next = afterOptions.current;
          afterOptions.current = null;
          next?.();
        }}
      >
        <SheetActions
          actions={[
            ...(view.canEdit
              ? [
                  {
                    key: "rename",
                    label: "Rename workbook",
                    Glyph: Pencil,
                    onPress: () => fromOptions(() => askToRename(link, title, "sheet")),
                  },
                  {
                    key: "add",
                    label: "Add sheet",
                    Glyph: Plus,
                    onPress: () => fromOptions(addSheet),
                  },
                ]
              : []),
            ...(commentsView.enabled
              ? [
                  {
                    key: "comments",
                    label: commentsButtonLabel(commentsView.openCount),
                    Glyph: MessageSquare,
                    onPress: () => fromOptions(link.comments.openSheet),
                  },
                ]
              : []),
          ]}
        />
      </CompactSheet>

      <DocCommentsSheet comments={link.comments} view={commentsView} people={people} />
    </SafeAreaView>
  );
}

/** A row's number at the left, kept in view as the grid scrolls sideways. */
const RowNumber = memo(function RowNumber({
  row,
  selected,
}: {
  readonly row: number;
  readonly selected: boolean;
}) {
  const { colors } = useTheme();
  return (
    <View
      style={[
        styles.rowNumber,
        {
          backgroundColor: selected ? colors.sheetsSurface : colors.surfaceMuted,
          borderColor: colors.border,
        },
      ]}
    >
      <AppText variant="caption" color={selected ? "sheets" : "secondary"}>
        {String(row)}
      </AppText>
    </View>
  );
});

/** One row of cells. */
const GridRow = memo(function GridRow({
  row,
  columns,
  looks,
  frozen,
  selectedCol,
  commented,
  remote,
  onSelect,
}: {
  readonly row: number;
  readonly columns: ReadonlyArray<{ readonly col: number; readonly width: number }>;
  readonly looks: ReadonlyArray<CellLook>;
  readonly frozen: boolean;
  readonly selectedCol: number | null;
  readonly commented: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly remote: ReadonlyMap<string, RemoteCell>;
  readonly onSelect: (row: number, col: number) => void;
}) {
  const { colors } = useTheme();
  return (
    <View style={[styles.row, { height: rowHeight }]}>
      {columns.map(({ col, width }, at) => {
        const look = looks[at];
        const address = cellAddress(row, col);
        const other = remote.get(address);
        const otherColor = other === undefined ? null : docPresenceColorOf(other.userId).strong;
        const selected = selectedCol === col;
        return (
          <Pressable
            key={col}
            accessibilityRole="button"
            accessibilityLabel={`${address}${look === undefined || look.text === "" ? ", empty" : `, ${look.text}`}`}
            accessibilityState={{ selected }}
            onPress={() => onSelect(row, col)}
            style={[
              styles.cell,
              {
                width,
                borderColor: colors.border,
                backgroundColor: look?.fill ?? (frozen ? colors.surfaceMuted : colors.surface),
              },
            ]}
          >
            <AppText
              variant="footnote"
              numberOfLines={1}
              style={[
                look?.numeric === true ? styles.mono : null,
                {
                  textAlign: look?.align ?? "left",
                  fontWeight: look?.bold === true || frozen ? "600" : "400",
                  fontStyle: look?.italic === true ? "italic" : "normal",
                  color:
                    look?.error === true ? colors.problem : (look?.textColor ?? colors.onSurface),
                },
              ]}
            >
              {look?.text ?? ""}
            </AppText>
            {commented.has(address) ? (
              <View style={[styles.commentCorner, { borderTopColor: colors.slides }]} />
            ) : null}
            {otherColor === null ? null : (
              <View
                pointerEvents="none"
                style={[StyleSheet.absoluteFill, styles.outline, { borderColor: otherColor }]}
              >
                <View style={[styles.nameChip, { backgroundColor: otherColor }]}>
                  <AppText variant="caption" numberOfLines={1} style={styles.nameChipText}>
                    {other?.name ?? ""}
                  </AppText>
                </View>
              </View>
            )}
            {selected ? (
              <View
                pointerEvents="none"
                style={[StyleSheet.absoluteFill, styles.outline, { borderColor: colors.sheets }]}
              />
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
});

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { alignItems: "center", justifyContent: "center" },
  row: { flexDirection: "row" },
  strong: { fontWeight: "600" },
  italic: { fontStyle: "italic" },
  mono: { fontFamily: fontFamilies.mono },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 44,
    paddingHorizontal: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  cellPill: {
    paddingHorizontal: 8,
    height: 26,
    borderRadius: 8,
    justifyContent: "center",
    minWidth: 44,
    alignItems: "center",
  },
  barInput: { flex: 1, minHeight: 40, fontSize: 15 },
  summary: { height: 22, justifyContent: "center" },
  corner: {
    borderRightWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerCell: {
    alignItems: "center",
    justifyContent: "center",
    borderRightWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowNumber: {
    height: rowHeight,
    alignItems: "center",
    justifyContent: "center",
    borderRightWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  cell: {
    height: rowHeight,
    justifyContent: "center",
    paddingHorizontal: 6,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  outline: { borderWidth: 2 },
  commentCorner: {
    position: "absolute",
    top: 0,
    right: 0,
    width: 0,
    height: 0,
    borderTopWidth: 8,
    borderLeftWidth: 8,
    borderLeftColor: "transparent",
  },
  nameChip: {
    position: "absolute",
    top: -14,
    left: -2,
    paddingHorizontal: 4,
    borderRadius: 3,
    maxWidth: 120,
  },
  nameChipText: { color: "#FFFFFF", fontSize: 10, lineHeight: 13 },
  tabs: { borderTopWidth: StyleSheet.hairlineWidth },
  tab: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    minHeight: 32,
    paddingHorizontal: 14,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
});

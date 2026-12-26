import { type ReactNode, useState } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { changedAtOf, docTitleOf } from "../lib/docsListModel.ts";
import {
  changedWhen,
  docLine,
  folderLine,
  type HereNow,
  newestChange,
  type PlaceFolder,
  type PlaceItem,
} from "../lib/spacesModel.ts";
import type { Doc } from "../lib/wire.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Banner } from "../ui/Banner.tsx";
import { DocKindRow, FolderRow } from "../ui/DocListRows.tsx";
import { type FilterPill, FilterPills } from "../ui/FilterPills.tsx";
import { ChevronLeft } from "../ui/icons.ts";
import { RoundIconButton } from "../ui/RoundIconButton.tsx";
import { SmallButton } from "../ui/SmallButton.tsx";
import type { DocActions } from "./useDocActions.ts";

/** Something a page's list could not be read for, and trying again. */
export interface ListProblem {
  readonly message: string;
  readonly onTryAgain: () => void;
}

/**
 * The page every place opens as: Personal, a Space, a folder of either,
 * and Shared with me. Back and the place's buttons, its name and what it
 * is, who has it, its pills, then its rows.
 */
export function PlaceHome({
  title,
  description,
  access,
  buttons,
  pills,
  problem,
  onDismissProblem,
  listProblem,
  known,
  empty,
  onRefresh,
  onBack,
  children,
}: {
  readonly title: string;
  readonly description: string | null;
  /** The quiet line under it: who can open what is here. */
  readonly access: string | null;
  /** The round buttons at the top right. */
  readonly buttons?: ReactNode;
  readonly pills: ReadonlyArray<FilterPill>;
  /** Why the last action failed, or `null`. */
  readonly problem: string | null;
  readonly onDismissProblem: () => void;
  readonly listProblem: ListProblem | null;
  /** Whether the lists can say that there is nothing (`isListKnown`): until then it is loading, or failed. */
  readonly known: boolean;
  /** Shown in place of the rows when there are none; `null` when there are. */
  readonly empty: { readonly words: string; readonly action?: ReactNode } | null;
  /** Reads everything here again: pull to refresh. */
  readonly onRefresh: () => Promise<unknown>;
  readonly onBack: () => void;
  readonly children: ReactNode;
}) {
  const { colors, spacing } = useTheme();
  const insets = useSafeAreaInsets();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = () => {
    setRefreshing(true);
    void onRefresh().finally(() => setRefreshing(false));
  };
  const failedEmpty = listProblem !== null && empty !== null && !known;
  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <PlaceTopBar onBack={onBack}>{buttons}</PlaceTopBar>
      {problem === null && (listProblem === null || failedEmpty) ? null : (
        <View
          style={{ paddingHorizontal: spacing.gutter, paddingBottom: spacing.sm, gap: spacing.sm }}
        >
          {listProblem === null || failedEmpty ? null : (
            <Banner
              tone="offline"
              message={listProblem.message}
              actionLabel="Try again"
              onAction={listProblem.onTryAgain}
            />
          )}
          {problem === null ? null : (
            <Banner
              tone="problem"
              message={problem}
              actionLabel="Dismiss"
              onAction={onDismissProblem}
            />
          )}
        </View>
      )}
      <ScrollView
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
        contentContainerStyle={{ paddingBottom: insets.bottom + spacing.xl }}
      >
        <View style={[styles.hero, { paddingHorizontal: spacing.gutter }]}>
          <AppText variant="display" accessibilityRole="header" style={styles.title}>
            {title}
          </AppText>
          {description === null ? null : (
            <AppText color="secondary" style={styles.description}>
              {description}
            </AppText>
          )}
          {access === null ? null : (
            <AppText variant="caption" color="secondary" style={styles.access}>
              {access}
            </AppText>
          )}
        </View>
        {pills.length === 0 ? null : <FilterPills accessibilityLabel="Show" pills={pills} />}
        <View style={[styles.rule, { backgroundColor: colors.border }]} />
        <View style={styles.rows}>
          {empty === null ? (
            children
          ) : known ? (
            <View style={[styles.center, { padding: spacing.xl, gap: spacing.md }]}>
              <AppText color="secondary" align="center">
                {empty.words}
              </AppText>
              {empty.action}
            </View>
          ) : listProblem !== null ? (
            <View style={[styles.center, { padding: spacing.xl, gap: spacing.md }]}>
              <AppText color="secondary" align="center">
                {listProblem.message}
              </AppText>
              <SmallButton label="Try again" onPress={listProblem.onTryAgain} />
            </View>
          ) : (
            <ActivityIndicator
              accessibilityLabel={`Loading ${title}`}
              color={colors.secondary}
              style={{ marginTop: spacing.xl }}
            />
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

/** Back at the left, a page's own buttons at the right. */
export function PlaceTopBar({
  onBack,
  children,
}: {
  readonly onBack: () => void;
  readonly children?: ReactNode;
}) {
  const { colors, spacing } = useTheme();
  return (
    <View style={[styles.topBar, { paddingHorizontal: spacing.gutter }]}>
      <RoundIconButton accessibilityLabel="Back" onPress={onBack}>
        <ChevronLeft size={20} color={colors.onSurface} strokeWidth={iconStroke.strong} />
      </RoundIconButton>
      <View style={styles.buttons}>{children}</View>
    </View>
  );
}

/** One doc's row in any of these lists; `note` says more after its kind. */
export function DocRow({
  doc,
  note,
  now,
  unsent,
  hereNow,
  actions,
}: {
  readonly doc: Doc;
  readonly note: string | null;
  readonly now: number;
  readonly unsent: ReadonlySet<string>;
  readonly hereNow: HereNow;
  readonly actions: DocActions;
}) {
  return (
    <DocKindRow
      kind={doc.kind}
      title={docTitleOf(doc.title)}
      line={docLine(doc, note, hereNow)}
      when={changedWhen(changedAtOf(doc), now)}
      unsent={unsent.has(doc.id)}
      onPress={() => actions.openDoc(doc.id)}
      onLongPress={actions.docMenu(doc)}
    />
  );
}

/** A place's rows: its docs (`renderDoc`) and folders, in the order given. */
export function PlaceRows<Folder extends PlaceFolder>({
  items,
  known,
  now,
  renderDoc,
  onOpenFolder,
  onFolderMenu,
}: {
  readonly items: ReadonlyArray<PlaceItem<Folder>>;
  /** Whether a folder with nothing to show is surely empty. */
  readonly known: boolean;
  readonly now: number;
  readonly renderDoc: (doc: Doc) => ReactNode;
  readonly onOpenFolder: (folder: Folder) => void;
  /** Its actions; missing for who may not change the folders. */
  readonly onFolderMenu?: ((folder: Folder) => void) | undefined;
}) {
  return items.map((item) => {
    if (item.kind === "doc") {
      return renderDoc(item.doc);
    }
    const { folder, docs } = item;
    const newest = newestChange(docs);
    return (
      <FolderRow
        key={`folder ${folder.id}`}
        title={folder.name}
        line={{ detail: folderLine(docs, known), live: null }}
        when={newest === undefined ? "" : changedWhen(newest, now)}
        onPress={() => onOpenFolder(folder)}
        onLongPress={onFolderMenu === undefined ? undefined : () => onFolderMenu(folder)}
      />
    );
  });
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: 50,
  },
  buttons: { flexDirection: "row", alignItems: "center", gap: 10 },
  hero: { gap: 10, paddingTop: 8, paddingBottom: 9 },
  title: { fontSize: 26, lineHeight: 32, letterSpacing: -0.78 },
  description: { fontSize: 14, lineHeight: 20 },
  access: { fontWeight: "400", letterSpacing: 0 },
  // The pills are 44 tall to tap around a 34 pill, which makes most of these gaps.
  rule: { height: StyleSheet.hairlineWidth, marginTop: 13 },
  rows: { paddingTop: 10, gap: 4 },
  center: { alignItems: "center", justifyContent: "center" },
});

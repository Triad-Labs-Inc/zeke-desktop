import { useFocusEffect, useRouter } from "expo-router";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import {
  type DocKindFilter,
  docKindFilters,
  docsOfKind,
  isListKnown,
  personalPath,
  recentDocsOf,
  spacePath,
  unsentMissingDocIds,
} from "../../src/lib/docsListModel.ts";
import {
  docPlaceLabel,
  hereNowOfOthers,
  personalLine,
  type RowLine,
  sharedWithMeLine,
  spaceLine,
  unplacedDocs,
} from "../../src/lib/spacesModel.ts";
import type { Doc } from "../../src/lib/wire.ts";
import { MoveToFolderSheet } from "../../src/screens/MoveToFolderSheet.tsx";
import { NewSheet } from "../../src/screens/NewSheet.tsx";
import { NewSpaceSheet } from "../../src/screens/NewSpaceSheet.tsx";
import { DocRow } from "../../src/screens/PlaceHome.tsx";
import { useDocActions } from "../../src/screens/useDocActions.ts";
import { useAppSession, useDocsList, useSpaces } from "../../src/state/AppSessionProvider.tsx";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../../src/theme/tokens.ts";
import { AppText } from "../../src/ui/AppText.tsx";
import { Avatar } from "../../src/ui/Avatar.tsx";
import { Banner } from "../../src/ui/Banner.tsx";
import { Card } from "../../src/ui/Card.tsx";
import { Disclosure } from "../../src/ui/Disclosure.tsx";
import { DocKindRow, DocsQuietLine, QuietLine } from "../../src/ui/DocListRows.tsx";
import { FilterPills } from "../../src/ui/FilterPills.tsx";
import { dockClearance } from "../../src/ui/FloatingDock.tsx";
import {
  ChevronLeft,
  FolderPlus,
  type Icon,
  Plus,
  Search,
  Shapes,
  Users,
} from "../../src/ui/icons.ts";
import { RoundIconButton } from "../../src/ui/RoundIconButton.tsx";
import { SmallButton } from "../../src/ui/SmallButton.tsx";
import { SpaceTile } from "../../src/ui/SpaceTile.tsx";
import { useMinuteClock } from "../../src/ui/useMinuteClock.ts";

/**
 * Spaces: one list of every place the person has documents in, as the
 * desktop sidebar has it: Personal first, then their Spaces in their own
 * order, then Shared with me as a row of its own, and the most recently
 * changed documents. The pills keep one kind, in the counts and in Recent.
 * Docs whose Space is not in the list, and docs the list lost that still
 * have unsent edits, keep a row at the end. + makes a document or a folder
 * in Personal, or a Space.
 */
export default function Spaces() {
  const { colors, spacing } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { session } = useAppSession();
  const { docsList, actions } = useDocsList();
  const { spaces, actions: spaceActions } = useSpaces();
  const docActions = useDocActions();
  const now = useMinuteClock();
  const [filter, setFilter] = useState<DocKindFilter>("all");
  const [sheet, setSheet] = useState<"new" | "space" | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  // A doc screen closing may have sent, or kept, edits: the quiet dots follow.
  useFocusEffect(
    useCallback(() => {
      void actions.refreshUnsent();
    }, [actions]),
  );

  const { docs } = docsList;
  const recent = useMemo(() => recentDocsOf(docs, filter), [docs, filter]);
  const unplaced = useMemo(
    () => docsOfKind(unplacedDocs(docs, spaces.spaces), filter),
    [docs, spaces.spaces, filter],
  );
  const unsent = useMemo(() => new Set(docsList.unsentDocIds), [docsList.unsentDocIds]);
  const unsentMissing = unsentMissingDocIds(docs, docsList.unsentDocIds);
  const spacesKnown = isListKnown(spaces);
  const docsKnown = isListKnown(docsList);
  const nothingRead =
    docs.length === 0 && docsList.folders.length === 0 && spaces.spaces.length === 0;
  const loading = docsList.status !== "ready" && nothingRead;
  const failedEmpty = docsList.problem !== null && nothingRead;
  const listProblem = docsList.problem ?? spaces.problem;

  const readAgain = () => Promise.all([actions.refresh(), spaceActions.refresh()]);
  const pullToRefresh = () => {
    setRefreshing(true);
    void readAgain().finally(() => setRefreshing(false));
  };

  const hereNow = hereNowOfOthers(spaces.hereNow, spaces.spaces);

  const docRow = (doc: Doc) => (
    <DocRow
      key={doc.id}
      doc={doc}
      note={docPlaceLabel(doc, spaces.spaces)}
      now={now}
      unsent={unsent}
      hereNow={hereNow}
      actions={docActions}
    />
  );

  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { paddingHorizontal: spacing.gutter }]}>
        <RoundIconButton
          accessibilityLabel="Back"
          onPress={() => (router.canGoBack() ? router.back() : router.replace("/home"))}
        >
          <ChevronLeft size={20} color={colors.onSurface} strokeWidth={iconStroke.strong} />
        </RoundIconButton>
        <AppText variant="display" accessibilityRole="header" style={[styles.fill, styles.title]}>
          Spaces
        </AppText>
        <RoundIconButton accessibilityLabel="Search" onPress={() => router.push("/search")}>
          <Search size={17} color={colors.onSurface} strokeWidth={iconStroke.strong} />
        </RoundIconButton>
        <RoundIconButton
          filled
          accessibilityLabel="New"
          accessibilityHint={
            docActions.creating
              ? "A new doc is on its way"
              : "Makes a doc, slides, a sheet, a whiteboard, a Space or a folder"
          }
          onPress={() => setSheet("new")}
        >
          <Plus size={18} color={colors.primaryForeground} strokeWidth={iconStroke.chevron} />
        </RoundIconButton>
      </View>

      {(listProblem === null || failedEmpty) && docActions.problem === null ? null : (
        <View
          style={{ paddingHorizontal: spacing.gutter, paddingBottom: spacing.sm, gap: spacing.sm }}
        >
          {listProblem === null || failedEmpty ? null : (
            <Banner
              tone="offline"
              message={listProblem}
              actionLabel="Try again"
              onAction={() => void readAgain()}
            />
          )}
          {docActions.problem === null ? null : (
            <Banner
              tone="problem"
              message={docActions.problem}
              actionLabel="Dismiss"
              onAction={docActions.dismissProblem}
            />
          )}
        </View>
      )}

      <ScrollView
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />}
        contentContainerStyle={{
          paddingTop: spacing.xs,
          paddingBottom: dockClearance(insets.bottom, false),
        }}
      >
        <FilterPills
          accessibilityLabel="Kinds"
          pills={docKindFilters.map((pill) => ({
            key: pill.filter,
            label: pill.label,
            selected: filter === pill.filter,
            onPress: () => setFilter(pill.filter),
            ...(pill.filter === "slides"
              ? { dotColor: colors.slides }
              : pill.filter === "sheets"
                ? { dotColor: colors.sheets }
                : pill.filter === "whiteboard"
                  ? { dotColor: colors.whiteboard }
                  : {}),
          }))}
        />
        {failedEmpty ? (
          <View style={[styles.center, { padding: spacing.xl, gap: spacing.md }]}>
            <AppText color="secondary" align="center">
              {docsList.problem ?? "Zeke couldn't load your docs."}
            </AppText>
            <SmallButton label="Try again" onPress={() => void readAgain()} />
          </View>
        ) : loading ? (
          <ActivityIndicator
            accessibilityLabel="Loading Spaces and docs"
            color={colors.secondary}
            style={{ marginTop: spacing.xl }}
          />
        ) : (
          <>
            <SectionLabel
              label="Spaces"
              {...(spacesKnown ? { count: spaces.spaces.length + 1 } : {})}
            />
            <View style={{ paddingHorizontal: spacing.gutter, gap: 10 }}>
              <Card radius={18}>
                <PlaceRow
                  leading={
                    <Avatar
                      name={session.account?.name ?? "?"}
                      tintKey={session.account?.id ?? null}
                      size={tileSize}
                      shape="circle"
                    />
                  }
                  name="Personal"
                  line={{ detail: personalLine(docs, filter, docsKnown), live: null }}
                  onPress={() => router.push(personalPath())}
                />
                {spaces.spaces.map((space) => (
                  <PlaceRow
                    key={space.id}
                    leading={<SpaceTile name={space.name} size={tileSize} />}
                    name={space.name}
                    line={spaceLine(space, docs, { filter, docsKnown, spacesKnown, hereNow })}
                    onPress={() => router.push(spacePath(space.id))}
                  />
                ))}
              </Card>
              <Card radius={18}>
                <PlaceRow
                  leading={<PlaceTile Glyph={Users} />}
                  name="Shared with me"
                  line={{ detail: sharedWithMeLine(docs, filter, docsKnown), live: null }}
                  onPress={() => router.push("/shared-with-me")}
                />
              </Card>
            </View>

            <SectionLabel label="Recent" />
            {recent.length === 0 ? (
              docsKnown ? (
                <DocsQuietLine>
                  {filter === "all"
                    ? "Docs, decks, sheets and whiteboards show here once they change."
                    : "Nothing of this kind yet."}
                </DocsQuietLine>
              ) : null
            ) : (
              recent.map(docRow)
            )}
            {unplaced.length === 0 || spaces.status !== "ready" ? null : (
              <>
                <SectionLabel label="In a Space not loaded yet" />
                {unplaced.map(docRow)}
              </>
            )}
            {unsentMissing.length === 0 ? null : (
              <>
                <SectionLabel label="Not synced" />
                {unsentMissing.map((docId) => (
                  // Its title went with the list: the row names what is left.
                  <DocKindRow
                    key={docId}
                    kind="doc"
                    title="Unsent edits"
                    line={{ detail: "Open it to save or discard them", live: null }}
                    when=""
                    unsent
                    onPress={() => docActions.openDoc(docId)}
                  />
                ))}
              </>
            )}
          </>
        )}
      </ScrollView>

      <NewSheet
        visible={sheet === "new"}
        title="New"
        onNew={(kind) => void docActions.newDoc(null, kind)}
        actions={[
          { key: "space", label: "New Space", Glyph: Shapes, onPress: () => setSheet("space") },
          {
            key: "folder",
            label: "New folder",
            Glyph: FolderPlus,
            // This list has no row for it, so it opens.
            onPress: () =>
              docActions.newFolder({ kind: "personal" }, ({ id }) => router.push(personalPath(id))),
          },
        ]}
        onClose={() => setSheet(null)}
      />
      <NewSpaceSheet
        visible={sheet === "space"}
        now={now}
        onCreated={(space) => router.push(spacePath(space.id))}
        onClose={() => setSheet(null)}
      />
      <MoveToFolderSheet {...docActions.moveSheet} />
    </SafeAreaView>
  );
}

const tileSize = 38;

/** A section's heading in small capitals, on the shell's gutter, with how many it lists. */
function SectionLabel({ label, count }: { readonly label: string; readonly count?: number }) {
  const { spacing } = useTheme();
  return (
    <View
      accessible
      accessibilityRole="header"
      accessibilityLabel={count === undefined ? label : `${label}, ${count}`}
      style={[styles.sectionLabel, { paddingHorizontal: spacing.gutter, paddingTop: spacing.lg }]}
    >
      <AppText variant="label" color="secondary" style={styles.upper}>
        {label}
      </AppText>
      {count === undefined ? null : (
        <AppText variant="caption" color="secondary" style={styles.count}>
          {String(count)}
        </AppText>
      )}
    </View>
  );
}

/** One place in the list: its tile or face, its name over what it holds and who has it. */
function PlaceRow({
  leading,
  name,
  line,
  onPress,
}: {
  readonly leading: ReactNode;
  readonly name: string;
  readonly line: RowLine;
  readonly onPress: () => void;
}) {
  const { colors, spacing } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[name, line.detail, line.live].filter(Boolean).join(", ")}
      onPress={onPress}
      style={({ pressed }) => [
        styles.placeRow,
        {
          paddingHorizontal: spacing.lg,
          backgroundColor: pressed ? colors.hover : "transparent",
        },
      ]}
    >
      {leading}
      <View style={styles.placeText}>
        <AppText numberOfLines={1} style={styles.placeName}>
          {name}
        </AppText>
        <QuietLine line={line} />
      </View>
      <Disclosure />
    </Pressable>
  );
}

function PlaceTile({ Glyph }: { readonly Glyph: Icon }) {
  const { colors } = useTheme();
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.placeTile, { backgroundColor: colors.surfaceMuted }]}
    >
      <Glyph size={18} color={colors.secondary} strokeWidth={iconStroke.regular} />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", minHeight: 56, gap: 10 },
  title: { fontSize: 24, lineHeight: 30, letterSpacing: -0.72 },
  center: { alignItems: "center", justifyContent: "center" },
  sectionLabel: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingBottom: 10,
  },
  upper: { textTransform: "uppercase" },
  count: { letterSpacing: 0 },
  placeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    minHeight: 66,
    paddingVertical: 13,
  },
  placeTile: {
    width: tileSize,
    height: tileSize,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  placeText: { flex: 1, minWidth: 0, gap: 2 },
  placeName: { fontWeight: "500" },
});

import type { BottomTabBarProps } from "expo-router/tabs";
import { useRouter } from "expo-router";
import { type ReactNode, useState } from "react";
import { Modal, Pressable, StyleSheet, View } from "react-native";
import type { Rollup, TabBadges } from "../lib/sidebarModel.ts";
import { NewMessageSheet } from "../screens/NewMessageSheet.tsx";
import { useRowActions } from "../screens/useRowActions.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "./AppText.tsx";
import { Disclosure } from "./Disclosure.tsx";
import {
  Bookmark,
  ChevronDown,
  ChevronsUpDown,
  Compass,
  House,
  type Icon,
  Inbox,
  MessageCircle,
  MessageSquareText,
  Plug,
  Search,
  Shapes,
  SquarePen,
} from "./icons.ts";
import { type CountNoun, UnreadMarks } from "./Marks.tsx";

/** The dock's capsule and its detached Search button. */
const dockHeight = 60;
const dockSide = 18;
const composeSize = 52;
const composeGap = 12;

/**
 * How far a tab's list must scroll past its last row so it clears the dock
 * (and the Compose button perched above Search on Home and DMs).
 */
export const dockClearance = (bottomInset: number, withCompose: boolean) =>
  (withCompose ? 140 : 110) + bottomInset;

const dockBottom = (bottomInset: number) => Math.max(bottomInset - 4, 14);

/** The Inbox counts unread items, not mentions. */
const inboxNoun: CountNoun = ["unread", "unread"];

type DockTab = "home" | "dms" | "inbox";

const dockTabs: ReadonlyArray<{
  readonly name: DockTab;
  readonly label: string;
  readonly Glyph: Icon;
}> = [
  { name: "home", label: "Home", Glyph: House },
  { name: "dms", label: "DMs", Glyph: MessageCircle },
  { name: "inbox", label: "Inbox", Glyph: Inbox },
];

export interface FloatingDockProps extends BottomTabBarProps {
  readonly badges: TabBadges;
  /** Each tab's spoken label with its marks. */
  readonly accessibilityLabels: Readonly<Record<DockTab, string>>;
  readonly threadsHaveNews: boolean;
  readonly mayBrowseChannels: boolean;
  /** How many saved messages' reminders are due: Later's pill, and a dot on More. */
  readonly laterDueCount: number;
}

/**
 * The workspace's tab bar, floating over the list: a capsule of Home, DMs,
 * Inbox and More, a detached Search button, and on Home and DMs a Compose
 * button above Search. More opens a card of the places that are not tabs:
 * Later (first, with its due reminders), Spaces (the Docs tab), Threads,
 * Browse channels and Zeke Sync.
 */
export function FloatingDock({
  state,
  emitter,
  navigateToTab,
  insets,
  badges,
  accessibilityLabels,
  threadsHaveNews,
  mayBrowseChannels,
  laterDueCount,
}: FloatingDockProps) {
  const router = useRouter();
  const { colors } = useTheme();
  const rows = useRowActions();
  const [moreOpen, setMoreOpen] = useState(false);
  const [composing, setComposing] = useState(false);
  const [capsuleWidth, setCapsuleWidth] = useState(0);
  const focusedName = state.routes[state.index]?.name;
  const bottom = dockBottom(insets.bottom);
  const withCompose = focusedName === "home" || focusedName === "dms";

  const goTo = (name: string) => {
    setMoreOpen(false);
    const route = state.routes.find((candidate) => candidate.name === name);
    if (route === undefined) {
      return;
    }
    const focused = route.name === focusedName;
    const event = emitter.emit({ type: "tabPress", target: route.key, canPreventDefault: true });
    if (!focused && !event.defaultPrevented) {
      navigateToTab(route.key);
    }
  };

  const openFromMore = (path: "/later" | "/threads" | "/channels" | "/slack-settings") => {
    setMoreOpen(false);
    router.push(path);
  };

  const shadow = {
    shadowColor: "#000000",
    shadowOpacity: 0.1,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  } as const;
  const floating = {
    backgroundColor: colors.dockSurface,
    borderColor: colors.border,
    ...shadow,
  };

  return (
    // Tall enough to hold the dock and Compose (a touch outside a view's
    // bounds never reaches it on iOS); the empty part lets touches through.
    <View
      pointerEvents="box-none"
      style={[
        styles.layer,
        { height: bottom + dockHeight + (withCompose ? composeGap + composeSize : 0) + 12 },
      ]}
    >
      {withCompose ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="New message"
          onPress={() => setComposing(true)}
          style={({ pressed }) => [
            styles.compose,
            floating,
            {
              right: dockSide + (dockHeight - composeSize) / 2,
              bottom: bottom + dockHeight + composeGap,
            },
            pressed ? { backgroundColor: colors.hover } : null,
          ]}
        >
          <SquarePen size={21} color={colors.onSurface} strokeWidth={iconStroke.regular} />
        </Pressable>
      ) : null}

      <View pointerEvents="box-none" style={[styles.dock, { bottom, paddingHorizontal: dockSide }]}>
        <View
          accessibilityRole="tablist"
          onLayout={(event) => setCapsuleWidth(event.nativeEvent.layout.width)}
          style={[styles.capsule, floating]}
        >
          {dockTabs.map(({ name, label, Glyph }) => {
            const route = state.routes.find((candidate) => candidate.name === name);
            const focused = focusedName === name && !moreOpen;
            return (
              <DockSlot
                key={name}
                label={label}
                accessibilityLabel={accessibilityLabels[name]}
                selected={focused}
                onPress={() => goTo(name)}
                {...(route === undefined
                  ? {}
                  : {
                      onLongPress: () => emitter.emit({ type: "tabLongPress", target: route.key }),
                    })}
                icon={
                  <Glyph
                    size={22}
                    color={focused ? colors.onSurface : colors.secondary}
                    strokeWidth={focused ? iconStroke.strong : iconStroke.regular}
                  />
                }
                marks={
                  name === "home" ? null : (
                    <DockMarks
                      rollup={badges[name]}
                      selected={focused}
                      {...(name === "inbox" ? { noun: inboxNoun } : {})}
                    />
                  )
                }
              />
            );
          })}
          <DockSlot
            label="More"
            accessibilityLabel={[
              "More",
              ...(laterDueCount > 0 ? [`${laterDueCount} due in Later`] : []),
              ...(threadsHaveNews ? ["new replies in Threads"] : []),
            ].join(", ")}
            accessibilityHint="Later, Spaces, Threads, Browse channels and Zeke Sync"
            expanded={moreOpen}
            selected={moreOpen || focusedName === "docs"}
            onPress={() => setMoreOpen((open) => !open)}
            icon={
              moreOpen ? (
                <ChevronDown size={22} color={colors.onSurface} strokeWidth={iconStroke.strong} />
              ) : (
                <ChevronsUpDown
                  size={22}
                  color={focusedName === "docs" ? colors.onSurface : colors.secondary}
                  strokeWidth={iconStroke.regular}
                />
              )
            }
            marks={
              moreOpen ? null : (
                <DockMarks
                  rollup={{ unread: threadsHaveNews || laterDueCount > 0, mentionCount: 0 }}
                  selected={focusedName === "docs"}
                />
              )
            }
          />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Search"
          accessibilityHint="Searches messages, files, channels and people"
          onPress={() => router.push("/search")}
          style={({ pressed }) => [
            styles.search,
            floating,
            pressed ? { backgroundColor: colors.hover } : null,
          ]}
        >
          <Search size={22} color={colors.onSurface} strokeWidth={iconStroke.regular} />
        </Pressable>
      </View>

      <Modal
        visible={moreOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setMoreOpen(false)}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close More"
          onPress={() => setMoreOpen(false)}
          style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]}
        />
        <View
          accessibilityViewIsModal
          style={[
            styles.popover,
            shadow,
            {
              left: dockSide,
              bottom: bottom + dockHeight + 10,
              ...(capsuleWidth > 0 ? { width: capsuleWidth } : { right: dockSide }),
              backgroundColor: colors.surface,
              borderColor: colors.border,
            },
          ]}
        >
          <MoreRow
            Glyph={Bookmark}
            label="Later"
            hint="Messages you saved, and their reminders"
            {...(laterDueCount > 0 ? { spokenDetail: `${laterDueCount} due` } : {})}
            trailing={
              laterDueCount > 0 ? (
                <View style={[styles.duePill, { backgroundColor: colors.removedSurface }]}>
                  <AppText variant="caption" color="problem">
                    {`${laterDueCount} due`}
                  </AppText>
                </View>
              ) : null
            }
            onPress={() => openFromMore("/later")}
          />
          <MoreRow
            Glyph={Shapes}
            label="Spaces"
            hint="Your Spaces, docs, decks, sheets and whiteboards"
            onPress={() => goTo("docs")}
          />
          <MoreRow
            Glyph={MessageSquareText}
            label="Threads"
            {...(threadsHaveNews ? { spokenDetail: "new replies" } : {})}
            trailing={<UnreadMarks unread={threadsHaveNews} mentionCount={0} />}
            onPress={() => openFromMore("/threads")}
          />
          {mayBrowseChannels ? (
            <MoreRow
              Glyph={Compass}
              label="Browse channels"
              onPress={() => openFromMore("/channels")}
            />
          ) : null}
          <View style={[styles.rule, { backgroundColor: colors.border }]} />
          <AppText variant="label" color="secondary" style={styles.groupLabel}>
            WORKSPACE
          </AppText>
          <MoreRow
            Glyph={Plug}
            label="Zeke Sync"
            hint="Your Slack account, direct messages and synced channels"
            trailing={<Disclosure detail="Slack" />}
            onPress={() => openFromMore("/slack-settings")}
          />
        </View>
      </Modal>

      <NewMessageSheet
        visible={composing}
        onClose={() => setComposing(false)}
        onOpened={rows.open}
      />
    </View>
  );
}

/** The clay dot or count at a dock icon's corner, cut out of the capsule. */
function DockMarks({
  rollup,
  selected,
  noun,
}: {
  readonly rollup: Rollup;
  readonly selected: boolean;
  readonly noun?: CountNoun;
}) {
  const { colors } = useTheme();
  return (
    <View style={styles.mark}>
      <UnreadMarks
        unread={rollup.unread}
        mentionCount={rollup.mentionCount}
        ringColor={selected ? colors.surfaceMuted : colors.surface}
        {...(noun === undefined ? {} : { countNoun: noun })}
      />
    </View>
  );
}

function DockSlot({
  label,
  accessibilityLabel,
  accessibilityHint,
  selected,
  expanded,
  onPress,
  onLongPress,
  icon,
  marks,
}: {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly accessibilityHint?: string;
  readonly selected: boolean;
  readonly expanded?: boolean;
  readonly onPress: () => void;
  readonly onLongPress?: () => void;
  readonly icon: ReactNode;
  readonly marks: ReactNode;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole={expanded === undefined ? "tab" : "button"}
      accessibilityLabel={accessibilityLabel}
      {...(accessibilityHint === undefined ? {} : { accessibilityHint })}
      accessibilityState={{ selected, ...(expanded === undefined ? {} : { expanded }) }}
      onPress={onPress}
      {...(onLongPress === undefined ? {} : { onLongPress })}
      style={styles.slotTarget}
    >
      {({ pressed }) => (
        <View
          style={[
            styles.slot,
            {
              backgroundColor: selected
                ? colors.surfaceMuted
                : pressed
                  ? colors.hover
                  : "transparent",
            },
          ]}
        >
          <View>
            {icon}
            {marks}
          </View>
          <AppText
            variant="caption"
            maxFontSizeMultiplier={1.2}
            numberOfLines={1}
            style={[styles.slotLabel, { color: selected ? colors.onSurface : colors.secondary }]}
          >
            {label}
          </AppText>
        </View>
      )}
    </Pressable>
  );
}

function MoreRow({
  Glyph,
  label,
  hint,
  spokenDetail,
  trailing,
  onPress,
}: {
  readonly Glyph: Icon;
  readonly label: string;
  readonly hint?: string;
  readonly spokenDetail?: string;
  readonly trailing?: ReactNode;
  readonly onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={spokenDetail === undefined ? label : `${label}, ${spokenDetail}`}
      {...(hint === undefined ? {} : { accessibilityHint: hint })}
      onPress={onPress}
      style={({ pressed }) => [
        styles.moreRow,
        { backgroundColor: pressed ? colors.hover : "transparent" },
      ]}
    >
      <View style={[styles.moreIcon, { backgroundColor: colors.surfaceMuted }]}>
        <Glyph size={18} color={colors.onSurface} strokeWidth={iconStroke.regular} />
      </View>
      <AppText variant="callout" numberOfLines={1} style={styles.fill}>
        {label}
      </AppText>
      {trailing}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  layer: { position: "absolute", left: 0, right: 0, bottom: 0 },
  dock: {
    position: "absolute",
    left: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  capsule: {
    flex: 1,
    height: dockHeight,
    borderRadius: dockHeight / 2,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 5,
  },
  slotTarget: { flex: 1, height: dockHeight - 10 },
  slot: {
    flex: 1,
    borderRadius: (dockHeight - 10) / 2,
    alignItems: "center",
    justifyContent: "center",
    gap: 1,
  },
  slotLabel: { fontSize: 10, lineHeight: 13, fontWeight: "500", letterSpacing: 0.1 },
  mark: { position: "absolute", top: -5, left: 14 },
  search: {
    width: dockHeight,
    height: dockHeight,
    borderRadius: dockHeight / 2,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  compose: {
    position: "absolute",
    width: composeSize,
    height: composeSize,
    borderRadius: composeSize / 2,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  popover: {
    position: "absolute",
    borderRadius: 28,
    borderWidth: 1,
    paddingVertical: 10,
    paddingHorizontal: 8,
  },
  moreRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 48,
    paddingHorizontal: 10,
    borderRadius: 18,
  },
  moreIcon: {
    width: 32,
    height: 32,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  rule: { height: StyleSheet.hairlineWidth, marginHorizontal: 10, marginVertical: 8 },
  groupLabel: { paddingHorizontal: 10, paddingBottom: 4 },
  duePill: { borderRadius: 10, paddingHorizontal: 8, paddingVertical: 2 },
});

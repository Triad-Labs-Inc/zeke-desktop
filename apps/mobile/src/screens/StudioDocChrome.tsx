import type { DocKind } from "@zeke/shared/docRules";
import { useRouter } from "expo-router";
import { type ReactNode, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { docStatusLabels } from "../lib/docScreenModel.ts";
import { docPath } from "../lib/docsListModel.ts";
import { sharePeopleOf } from "../lib/docShareModel.ts";
import {
  useDocServices,
  useDocsListActions,
  useWorkspaceMembers,
} from "../state/AppSessionProvider.tsx";
import type { DocScreenLink } from "../state/docScreenLink.ts";
import {
  createStudioDocLink,
  type StudioDocLink,
  type StudioDocScreen,
} from "../state/docStudioLink.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { askForText } from "../ui/actionMenu.ts";
import { AppText } from "../ui/AppText.tsx";
import { Banner } from "../ui/Banner.tsx";
import { ChevronLeft, Eye, MessageSquare, WifiOff } from "../ui/icons.ts";
import { RoundIconButton } from "../ui/RoundIconButton.tsx";
import { useMinuteClock } from "../ui/useMinuteClock.ts";
import { DocAgentRunsStrip } from "./DocAgentRunsStrip.tsx";
import { DocNoticeStrip } from "./DocNoticeStrip.tsx";
import { DocPresenceFaces } from "./DocPresenceFaces.tsx";

/**
 * What a deck's and a workbook's screens share: the link to the doc's sync
 * (`docStudioLink.ts`), made once per screen and started while it shows,
 * where the screen goes when the doc is gone or a rescue copy opens, the
 * people comments can mention, the lines of what agents changed, and the
 * calm centered header.
 */
export const useStudioDocLink = (docId: string, kind: DocKind) => {
  const docs = useDocServices();
  const members = useWorkspaceMembers();
  const now = useMinuteClock();
  const [link] = useState<StudioDocLink>(() => createStudioDocLink({ docId, kind, docs }));
  const view = useSyncExternalStore(link.subscribe, link.view);
  const commentsView = useSyncExternalStore(link.comments.subscribe, link.comments.view);
  const viewerId = docs.viewerId();
  const people = useMemo(() => sharePeopleOf(members, viewerId, now), [members, viewerId, now]);
  useOpenDocLink(link);
  const agentRunsView = useSyncExternalStore(link.agentRuns.subscribe, link.agentRuns.view);
  const agentRunsStrip =
    viewerId === null ? null : (
      <DocAgentRunsStrip
        view={agentRunsView}
        agentRuns={link.agentRuns}
        viewerId={viewerId}
        canUndo={view.canEdit}
        now={now}
      />
    );
  return { link, view, commentsView, people, docs, agentRunsStrip, changes: agentRunsView.marks };
};

/** Tells the link what `screen` does for it now: whatever is typed or shown by then. */
export const useStudioDocScreen = (link: StudioDocLink, screen: StudioDocScreen) => {
  useEffect(() => {
    link.setScreen(screen);
  });
  useEffect(() => () => link.setScreen(null), [link]);
};

/** Opens a document's link while its screen shows, and goes where the link sends the person. */
export const useOpenDocLink = (link: Pick<DocScreenLink, "start" | "subscribe" | "takeLeave">) => {
  const router = useRouter();
  const docsList = useDocsListActions();

  useEffect(() => link.start(), [link]);

  // A copy saved from a gone doc opens in its place; Close goes back. Each once.
  useEffect(
    () =>
      link.subscribe(() => {
        const leave = link.takeLeave();
        if (leave === null) return;
        if (leave.kind === "back") {
          if (router.canGoBack()) router.back();
          else router.replace("/docs");
          return;
        }
        void docsList.refresh();
        if (leave.replace) router.replace(docPath(leave.docId));
        else router.push(docPath(leave.docId));
      }),
    [link, router, docsList],
  );
};

const renameTitles = {
  deck: "Rename deck",
  sheet: "Rename workbook",
  whiteboard: "Rename whiteboard",
} as const;

/** Asks for a new title for the document and sends it. */
export const askToRename = (
  link: Pick<DocScreenLink, "rename">,
  current: string,
  noun: keyof typeof renameTitles,
) =>
  askForText({
    title: renameTitles[noun],
    value: current,
    submitLabel: "Rename",
    onSubmit: (title) => link.rename(title),
  });

/**
 * The header of a deck, a workbook or a whiteboard: Back, the title
 * centered with a quiet line under it (the slide counter, the sheet's name,
 * or what the person may do), the others' faces, and the screen's own
 * actions. A whiteboard counts who is `here` in that line instead: their
 * pointers are on the board.
 */
export function StudioDocHeader({
  title,
  subtitle,
  here,
  link,
  onTitlePress,
  children,
}: {
  readonly title: string;
  readonly subtitle: string;
  /** How many are here in words, in place of their faces. */
  readonly here?: string | null;
  readonly link: Pick<DocScreenLink, "subscribe" | "view" | "saveCopy">;
  readonly onTitlePress?: () => void;
  /** The actions at the right end. */
  readonly children: ReactNode;
}) {
  const router = useRouter();
  const { colors, spacing } = useTheme();
  const view = useSyncExternalStore(link.subscribe, link.view);
  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/docs");
  };
  const pill = view.pill;
  const words = [here, subtitle, pill === null ? null : docStatusLabels[pill]];
  return (
    <View>
      <View style={[styles.header, { paddingHorizontal: spacing.lg, gap: spacing.sm }]}>
        <RoundIconButton accessibilityLabel="Back" onPress={back}>
          <ChevronLeft size={20} color={colors.onSurface} strokeWidth={iconStroke.strong} />
        </RoundIconButton>
        <Pressable
          style={styles.middle}
          disabled={onTitlePress === undefined}
          {...(onTitlePress === undefined
            ? { accessibilityRole: "header" as const }
            : {
                accessibilityRole: "button" as const,
                accessibilityHint: "Renames it",
                onPress: onTitlePress,
              })}
        >
          <AppText variant="headline" align="center" numberOfLines={1}>
            {title.trim() === "" ? "Untitled" : title}
          </AppText>
          <View style={styles.subline}>
            {pill === null ? null : pill === "offline" ? (
              <WifiOff size={12} color={colors.secondary} strokeWidth={iconStroke.strong} />
            ) : pill === "view" ? (
              <Eye size={12} color={colors.secondary} strokeWidth={iconStroke.strong} />
            ) : (
              <MessageSquare size={12} color={colors.secondary} strokeWidth={iconStroke.strong} />
            )}
            <AppText
              variant="footnote"
              color={here == null ? "secondary" : "added"}
              numberOfLines={1}
            >
              {words.filter(Boolean).join(" · ")}
            </AppText>
          </View>
        </Pressable>
        {here === undefined ? <DocPresenceFaces others={view.others} /> : null}
        {children}
      </View>
      {view.notice === null ? null : (
        <DocNoticeStrip
          notice={view.notice}
          saving={view.rescue.busy === "save"}
          onSaveCopy={() => {
            void link.saveCopy();
          }}
        />
      )}
      {view.rescue.problem === null || view.notice?.rescue !== true ? null : (
        <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.sm }}>
          <Banner tone="problem" message={view.rescue.problem} />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", minHeight: 60 },
  middle: { flex: 1, minWidth: 0, alignItems: "center" },
  subline: { flexDirection: "row", alignItems: "center", gap: 4, maxWidth: "100%" },
});

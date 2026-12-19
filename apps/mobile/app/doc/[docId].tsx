import type { DocKind } from "@zeke/shared/docRules";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { isCommentId } from "../../src/lib/docEditorBridge.ts";
import { type DocCommentFocus, DocEditorView } from "../../src/screens/DocEditorView.tsx";
import { SheetsEditorView } from "../../src/screens/SheetsEditorView.tsx";
import { SlidesEditorView } from "../../src/screens/SlidesEditorView.tsx";
import { useDocPushFocus } from "../../src/screens/usePushFocus.ts";
import { useDocServices, useDocsList } from "../../src/state/AppSessionProvider.tsx";
import { useTheme } from "../../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../../src/theme/tokens.ts";
import { AppText } from "../../src/ui/AppText.tsx";
import { ChevronLeft } from "../../src/ui/icons.ts";
import { RoundIconButton } from "../../src/ui/RoundIconButton.tsx";
import { SmallButton } from "../../src/ui/SmallButton.tsx";

/** What the screen knows of the doc's kind: known, still asked, or not readable now. */
type KindState =
  | { readonly status: "known"; readonly kind: DocKind }
  | { readonly status: "asking" }
  | { readonly status: "failed"; readonly problem: string };

/**
 * A doc, deck or workbook of the workspace the person is in. The root
 * layout's guard keeps this route to a signed-in person inside a workspace
 * (`j1Router.ts`). Its kind comes from the docs list at once, else from
 * what the phone kept of it, else from the server (a link opened cold,
 * an Inbox item, a search hit); a prose doc opens in `DocEditorView`, a
 * deck in `SlidesEditorView`, a workbook in `SheetsEditorView`. One whose
 * kind cannot be read now is never opened as a prose doc on a guess: the
 * prose editor would write its own content into a deck's copy.
 *
 * `commentId` (an Inbox item or a notification) opens that comment's
 * thread once the comments load, for someone who may comment; a later tap
 * on a comment of this doc changes it in place with a new `focusKey`
 * (`PushRouter`). While it is in front, the doc's own pushes show no banner.
 */
export default function DocScreen() {
  const { docId, commentId, focusKey } = useLocalSearchParams<{
    docId: string;
    commentId?: string;
    focusKey?: string;
  }>();
  useDocPushFocus(docId);
  const commentFocus = useMemo<DocCommentFocus | undefined>(
    () => (isCommentId(commentId) ? { commentId, tap: focusKey } : undefined),
    [commentId, focusKey],
  );
  const { docsList } = useDocsList();
  const docs = useDocServices();
  const listedKind = docsList.docs.find(({ id }) => id === docId)?.kind;
  /** The server's or the phone's answer, for the try it answered (Try again asks once more). */
  const [answer, setAnswer] = useState<{ readonly attempt: number; readonly state: KindState }>({
    attempt: -1,
    state: { status: "asking" },
  });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const asking = attempt;
    const settle = (state: KindState) => {
      if (!cancelled) setAnswer({ attempt: asking, state });
    };
    if (listedKind === undefined) {
      void (async () => {
        const kept = await docs.listedDoc(docId);
        if (kept !== undefined) {
          settle({ status: "known", kind: kept.kind });
          return;
        }
        if (cancelled) return;
        const details = await docs.docDetails(docId);
        if (details.ok) {
          settle({ status: "known", kind: details.value.kind });
        } else if (details.accessLost === true) {
          // Gone for the person: the doc screen says so, whatever it was.
          settle({ status: "known", kind: "doc" });
        } else {
          settle({ status: "failed", problem: details.problem });
        }
      })();
    }
    return () => {
      cancelled = true;
    };
  }, [docs, docId, listedKind, attempt]);

  const asked: KindState = answer.attempt === attempt ? answer.state : { status: "asking" };
  const kind = listedKind ?? (asked.status === "known" ? asked.kind : undefined);
  if (kind === "slides") {
    return <SlidesEditorView key={docId} docId={docId} commentFocus={commentFocus} />;
  }
  if (kind === "sheets") {
    return <SheetsEditorView key={docId} docId={docId} commentFocus={commentFocus} />;
  }
  if (kind === "doc") {
    return <DocEditorView key={docId} docId={docId} commentFocus={commentFocus} />;
  }
  return (
    <KindUnknown
      problem={asked.status === "failed" ? asked.problem : null}
      onRetry={() => setAttempt((count) => count + 1)}
    />
  );
}

/** While the kind is asked, or when it could not be read: Back, and Try again. */
function KindUnknown({
  problem,
  onRetry,
}: {
  readonly problem: string | null;
  readonly onRetry: () => void;
}) {
  const router = useRouter();
  const { colors, spacing } = useTheme();
  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View style={[styles.header, { paddingHorizontal: spacing.lg }]}>
        <RoundIconButton
          accessibilityLabel="Back"
          onPress={() => {
            if (router.canGoBack()) router.back();
            else router.replace("/docs");
          }}
        >
          <ChevronLeft size={20} color={colors.onSurface} strokeWidth={iconStroke.strong} />
        </RoundIconButton>
      </View>
      <View style={[styles.fill, styles.center, { padding: spacing.xl, gap: spacing.md }]}>
        <AppText color="secondary" align="center">
          {problem ?? "Opening…"}
        </AppText>
        {problem === null ? null : <SmallButton label="Try again" onPress={onRetry} />}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", minHeight: 60 },
  center: { alignItems: "center", justifyContent: "center" },
});

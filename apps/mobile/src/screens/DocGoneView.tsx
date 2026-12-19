import { StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { type DocKind, docKindNounOf } from "@zeke/shared/docRules";
import { type DocGone, docGoneTitleOf, docGoneTitles } from "../lib/docScreenModel.ts";
import type { DocRescueView } from "../state/docEditorLink.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "../ui/AppText.tsx";
import { BackButton } from "../ui/BackButton.tsx";
import { Button } from "../ui/Button.tsx";

/**
 * A doc that is gone for the person (Paper M21): their access ended, or
 * it was deleted. The screen holds nothing of the doc any more (no
 * editor, title, text, comments, faces or Share): only an empty page with
 * Back, and over it the modal. With edits made here that never reached
 * the doc, it offers "Save as a new private doc"; Close discards them and
 * goes back. A save that fails says why and stays, to try again.
 */
export function DocGoneView({
  gone,
  kind,
  rescue,
  onSave,
  onClose,
}: {
  readonly gone: DocGone;
  /** A deck or sheet is named as one; a prose doc when left out. */
  readonly kind?: DocKind;
  readonly rescue: DocRescueView;
  readonly onSave: () => void;
  readonly onClose: () => void;
}) {
  const { colors } = useTheme();
  const busy = rescue.busy !== null;
  return (
    <SafeAreaView edges={["top"]} style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View
        style={[
          styles.header,
          { backgroundColor: colors.surfacePaper, borderBottomColor: colors.border },
        ]}
      >
        <View style={styles.back}>
          {/* Opened from a notification, the doc may have nothing under it. */}
          <BackButton fallback="/docs" />
        </View>
      </View>
      <View style={styles.fill} />
      <View
        accessibilityViewIsModal
        style={[StyleSheet.absoluteFill, styles.center, { backgroundColor: colors.scrim }]}
      >
        <View style={[styles.dialog, { backgroundColor: colors.surface }]}>
          <AppText variant="display" accessibilityRole="header" style={styles.title}>
            {kind === undefined || kind === "doc"
              ? docGoneTitles[gone.why]
              : docGoneTitleOf(gone.why, kind)}
          </AppText>
          {rescue.problem === null ? null : (
            <View accessibilityRole="alert">
              <AppText variant="footnote" color="problem">
                {rescue.problem}
              </AppText>
            </View>
          )}
          <View style={styles.buttons}>
            {gone.canRescue ? (
              <Button
                label={`Save as a new private ${docKindNounOf(kind ?? "doc")}`}
                busy={rescue.busy === "save"}
                disabled={busy}
                accessibilityHint="Keeps the edits you made here in a new doc only you can see."
                onPress={onSave}
              />
            ) : null}
            <Button
              variant={gone.canRescue ? "secondary" : "primary"}
              label="Close"
              busy={rescue.busy === "close"}
              disabled={busy}
              {...(gone.canRescue
                ? { accessibilityHint: "Your edits that didn't reach this doc are discarded." }
                : {})}
              onPress={onClose}
            />
          </View>
        </View>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  // Paper M21: the doc's 44-point bar with only Back, on the empty page.
  header: {
    height: 44,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 8,
    paddingRight: 4,
    borderBottomWidth: 1,
  },
  back: { width: 44, height: 44, justifyContent: "center", paddingLeft: 8 },
  center: { alignItems: "center", justifyContent: "center", paddingHorizontal: 24 },
  // Paper M21: 342 wide, 16 round, 24 above, 20 around, 20 between title and buttons.
  dialog: {
    width: "100%",
    maxWidth: 342,
    borderRadius: 16,
    paddingTop: 24,
    paddingHorizontal: 20,
    paddingBottom: 20,
    gap: 20,
    shadowColor: "#000000",
    shadowOpacity: 0.18,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 12 },
    elevation: 12,
  },
  title: { fontSize: 20, lineHeight: 26, letterSpacing: 0 },
  buttons: { gap: 10 },
});

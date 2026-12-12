import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { docTitleOf } from "../lib/docsListModel.ts";
import {
  type ShareADocPlace,
  shareADocDefaultRole,
  shareADocTarget,
  shareADocTitle,
} from "../lib/docShareModel.ts";
import type { Doc, DocRole } from "../lib/wire.ts";
import { useDocServices, useDocsList } from "../state/AppSessionProvider.tsx";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Banner } from "../ui/Banner.tsx";
import { FileText } from "../ui/icons.ts";
import { Sheet } from "../ui/Sheet.tsx";
import { DocRoleChip } from "./DocRoleMenu.tsx";

/**
 * "Share a doc" from a channel's or a one-to-one's Docs tab (Paper M16),
 * as the desktop's: one of the person's own docs not yet shared here,
 * with the role it gives (a channel reads, a person edits, to start),
 * shared in one tap. The server posts the doc's card here.
 */
export function ShareADocSheet({
  place,
  shareable,
  visible,
  onClose,
}: {
  readonly place: ShareADocPlace;
  readonly shareable: ReadonlyArray<Doc>;
  readonly visible: boolean;
  readonly onClose: () => void;
}) {
  const { colors, radii, spacing } = useTheme();
  const docs = useDocServices();
  const { actions: docsList } = useDocsList();
  const [role, setRole] = useState<DocRole>(() => shareADocDefaultRole(place));
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Each opening starts afresh: the place's own role, and no problem from before.
  const [wasVisible, setWasVisible] = useState(visible);
  if (wasVisible !== visible) {
    setWasVisible(visible);
    if (visible) {
      setRole(shareADocDefaultRole(place));
      setProblem(null);
    }
  }

  const share = async (doc: Doc) => {
    if (busy) {
      return;
    }
    setBusy(true);
    const result = await docs.shareDoc(doc.id, shareADocTarget(place), role);
    setBusy(false);
    if (!result.ok) {
      setProblem(result.problem);
      return;
    }
    setProblem(null);
    onClose();
    // The tab lists the doc at once, without waiting for the room's notice.
    void docsList.refresh();
  };

  return (
    <Sheet
      visible={visible}
      title={shareADocTitle(place)}
      onClose={onClose}
      leading={{ label: "Cancel", onPress: onClose }}
    >
      <View style={[styles.roleRow, { gap: spacing.sm }]}>
        <AppText variant="footnote" color="secondary" style={styles.fill}>
          {place.kind === "channel" ? `Everyone in #${place.name}` : place.name}
        </AppText>
        <DocRoleChip
          role={role}
          onRole={setRole}
          accessibilityHint="Choose what they can do with the doc."
        />
      </View>
      {problem === null ? null : (
        <Banner
          tone="problem"
          message={problem}
          actionLabel="Dismiss"
          onAction={() => setProblem(null)}
        />
      )}
      <View>
        {shareable.map((doc) => {
          const title = docTitleOf(doc.title);
          return (
            <Pressable
              key={doc.id}
              accessibilityRole="button"
              accessibilityLabel={`Share ${title}`}
              accessibilityState={{ disabled: busy }}
              disabled={busy}
              onPress={() => void share(doc)}
              style={({ pressed }) => [
                styles.row,
                {
                  gap: spacing.md,
                  borderBottomColor: colors.border,
                  backgroundColor: pressed ? colors.hover : "transparent",
                  opacity: busy ? 0.6 : 1,
                },
              ]}
            >
              <View
                style={[
                  styles.tile,
                  { borderRadius: radii.md, backgroundColor: colors.surfaceMuted },
                ]}
              >
                <FileText size={18} color={colors.onSurface} strokeWidth={iconStroke.regular} />
              </View>
              <AppText numberOfLines={1} style={styles.fill}>
                {title}
              </AppText>
            </Pressable>
          );
        })}
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  roleRow: { flexDirection: "row", alignItems: "center" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 56,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tile: { width: 36, height: 36, alignItems: "center", justifyContent: "center" },
});

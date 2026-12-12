import { ActivityIndicator, Alert, Pressable, StyleSheet, View } from "react-native";
import { docAdminCopy, turnedOnWords, turnOffAllWords } from "../src/lib/docAdminModel.ts";
import { docTitleOf } from "../src/lib/docsListModel.ts";
import type { WorkspacePublicDocLink } from "../src/lib/wire.ts";
import { useCurrentWorkspace, useWorkspace } from "../src/state/AppSessionProvider.tsx";
import {
  type DocAdminController,
  offNeedsConfirming,
  shownLinksEnabled,
} from "../src/state/docAdminController.ts";
import { useDocAdmin } from "../src/state/useManagement.ts";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { AppText } from "../src/ui/AppText.tsx";
import { BackButton } from "../src/ui/BackButton.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Card } from "../src/ui/Card.tsx";
import { ScreenContainer } from "../src/ui/ScreenContainer.tsx";
import { SwitchRow } from "../src/ui/SwitchRow.tsx";
import { useMinuteClock } from "../src/ui/useMinuteClock.ts";

/**
 * Workspace settings › Docs (Paper M19): one switch for every public link
 * in the workspace, and every doc with one on, who turned it on and when,
 * with Turn off for each. Owners and admins only; anyone else is told so.
 * Keyed by account and workspace, so nothing of one shows in another.
 */
export default function DocsSettingsScreen() {
  const { workspace } = useWorkspace();
  return <DocsSettings key={`${workspace.accountId ?? ""}:${workspace.workspaceId ?? ""}`} />;
}

function DocsSettings() {
  const { colors, spacing } = useTheme();
  const current = useCurrentWorkspace();
  const { docLinks, actions } = useDocAdmin();
  const now = useMinuteClock();
  const enabled = shownLinksEnabled(docLinks, current);
  const links = docLinks.links?.links ?? [];
  const firstReadPending = docLinks.links === null && docLinks.status !== "error";

  const onSwitch = (next: boolean) => {
    if (next || !offNeedsConfirming(docLinks)) {
      void actions.setEnabled(next);
      return;
    }
    Alert.alert(
      "Turn off public links?",
      turnOffAllWords(docLinks.links === null ? null : links.length),
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Turn off public links",
          style: "destructive",
          onPress: () => {
            void actions.setEnabled(false);
          },
        },
      ],
    );
  };

  return (
    <ScreenContainer>
      <View style={styles.back}>
        <BackButton />
      </View>
      <View style={styles.title}>
        <AppText variant="display" accessibilityRole="header" style={styles.titleText}>
          Docs
        </AppText>
        {current === undefined ? null : (
          <AppText color="secondary" numberOfLines={1} style={styles.workspace}>
            {current.name}
          </AppText>
        )}
      </View>

      {!docLinks.allowed ? (
        <AppText color="secondary">{docAdminCopy.notAllowed}</AppText>
      ) : (
        <>
          {docLinks.actionProblem === null ? null : (
            <Banner
              tone="problem"
              message={docLinks.actionProblem}
              actionLabel="Dismiss"
              onAction={actions.dismissProblem}
            />
          )}
          <Card>
            <SwitchRow
              label="Allow public links"
              value={enabled}
              // Off before the first read answered could turn off links nobody saw.
              disabled={docLinks.pendingEnabled !== null || firstReadPending}
              onChange={onSwitch}
            />
          </Card>

          <View style={[styles.section, { gap: spacing.sm }]}>
            <View style={styles.sectionLabel}>
              <AppText variant="caption" color="secondary" style={styles.label}>
                PUBLIC LINKS
              </AppText>
              {links.length > 0 ? (
                <AppText variant="footnote" color="secondary">
                  {String(links.length)}
                </AppText>
              ) : null}
            </View>
            {docLinks.links === null ? (
              docLinks.status === "error" ? (
                <Banner
                  tone="offline"
                  message={docLinks.problem ?? docAdminCopy.loadFailed}
                  actionLabel="Try again"
                  onAction={() => {
                    void actions.reload();
                  }}
                />
              ) : (
                <ActivityIndicator
                  accessibilityLabel="Loading public links"
                  color={colors.secondary}
                />
              )
            ) : links.length === 0 ? (
              <AppText variant="footnote" color="secondary">
                {enabled ? docAdminCopy.noLinks : docAdminCopy.linksOff}
              </AppText>
            ) : (
              <Card>
                {links.map((link) => (
                  <PublicLinkRow
                    key={link.docId}
                    link={link}
                    now={now}
                    revoking={docLinks.revoking.includes(link.docId)}
                    // The switch's change decides every link: one at a time.
                    blocked={docLinks.pendingEnabled !== null}
                    actions={actions}
                  />
                ))}
              </Card>
            )}
            {docLinks.links !== null && docLinks.status === "error" ? (
              <Banner
                tone="offline"
                message={docLinks.problem ?? docAdminCopy.loadFailed}
                actionLabel="Try again"
                onAction={() => {
                  void actions.reload();
                }}
              />
            ) : null}
          </View>
        </>
      )}
    </ScreenContainer>
  );
}

/** One doc with its link on (Paper M19): its title, who turned it on and when, Turn off. */
function PublicLinkRow({
  link,
  now,
  revoking,
  blocked,
  actions,
}: {
  readonly link: WorkspacePublicDocLink;
  readonly now: number;
  readonly revoking: boolean;
  readonly blocked: boolean;
  readonly actions: DocAdminController;
}) {
  const { colors } = useTheme();
  const title = docTitleOf(link.title);
  const disabled = revoking || blocked;
  return (
    <View style={styles.row}>
      <View style={styles.rowText}>
        <AppText numberOfLines={1}>{title}</AppText>
        <AppText variant="footnote" color="secondary" numberOfLines={1} style={styles.rowDetail}>
          {turnedOnWords(link.enabledByName, link.enabledAt, now)}
        </AppText>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Turn off public link for ${title}`}
        accessibilityState={{ disabled, busy: revoking }}
        disabled={disabled}
        hitSlop={8}
        onPress={() => {
          void actions.revoke(link.docId);
        }}
        style={styles.turnOff}
      >
        <AppText
          variant="callout"
          numberOfLines={1}
          maxFontSizeMultiplier={1.25}
          align="right"
          style={{ color: disabled ? colors.disabled : colors.removed }}
        >
          Turn off
        </AppText>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  back: { flexDirection: "row" },
  // Paper M19: "Docs" at 26, the workspace's name under it.
  title: { gap: 2, paddingHorizontal: 4 },
  titleText: { fontSize: 26, lineHeight: 32, letterSpacing: -0.26 },
  workspace: { fontSize: 15, lineHeight: 20 },
  section: { paddingTop: 6 },
  sectionLabel: { flexDirection: "row", alignItems: "center", paddingHorizontal: 4 },
  label: { flex: 1, letterSpacing: 0.72 },
  // Paper M19: 10 above and below, 14 in, Turn off at the end on one line.
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 10,
    paddingHorizontal: 14,
  },
  rowText: { flex: 1, minWidth: 0 },
  rowDetail: { fontSize: 14 },
  turnOff: { minHeight: 44, justifyContent: "center", flexShrink: 0 },
});

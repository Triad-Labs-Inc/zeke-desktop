import {
  notifyAboutLabels,
  notifyAboutValues,
  pausedUntilOf,
  pausePresetLabels,
  pausePresetValues,
} from "@zeke/shared/notifySettings";
import { useEffect } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { pauseLabel, pushStatusOf } from "../src/lib/notificationSettingsModel.ts";
import { useNotificationSettings, usePush } from "../src/state/AppSessionProvider.tsx";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { iconStroke } from "../src/theme/tokens.ts";
import { AppText } from "../src/ui/AppText.tsx";
import { BackButton } from "../src/ui/BackButton.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Button } from "../src/ui/Button.tsx";
import { Card } from "../src/ui/Card.tsx";
import { Check } from "../src/ui/icons.ts";
import { ScreenContainer } from "../src/ui/ScreenContainer.tsx";
import { SwitchRow } from "../src/ui/SwitchRow.tsx";
import { useMinuteClock } from "../src/ui/useMinuteClock.ts";

function SectionTitle({ children }: { readonly children: string }) {
  return (
    <AppText
      variant="footnote"
      color="secondary"
      accessibilityRole="header"
      style={styles.sectionTitle}
    >
      {children}
    </AppText>
  );
}

/**
 * The account's notification settings, for every workspace and device:
 * pause, what notifies, how a notification looks and sounds, and whether
 * this iPhone gets pushes at all.
 */
export default function NotificationSettingsScreen() {
  const { colors, spacing } = useTheme();
  const { settings, actions } = useNotificationSettings();
  const { push, actions: pushActions } = usePush();
  const now = useMinuteClock();

  useEffect(() => {
    actions.ensureLoaded();
    void pushActions.refreshPermission();
  }, [actions, pushActions]);

  const values = settings.settings;
  const paused = values === null ? null : pauseLabel(values.pausedUntil, now);
  const pushStatus = pushStatusOf({
    available: push.available,
    permission: push.permission,
    registered: push.registered,
    registering: push.registering,
  });
  const rowStyle = ({ pressed }: { readonly pressed: boolean }) => [
    styles.row,
    { padding: spacing.lg, gap: spacing.md },
    pressed && { backgroundColor: colors.hover },
  ];

  return (
    <ScreenContainer>
      <View style={[styles.header, { gap: spacing.md }]}>
        <BackButton />
        <AppText variant="title" accessibilityRole="header">
          Notifications
        </AppText>
      </View>

      <AppText variant="footnote" color="secondary">
        These settings are for your account, on every workspace and device.
      </AppText>

      {settings.problem === null ? null : (
        <Banner
          tone="problem"
          message={settings.problem}
          actionLabel="Dismiss"
          onAction={actions.dismissProblem}
        />
      )}

      {values === null ? (
        settings.status === "failed" ? (
          <Banner
            tone="offline"
            message="Couldn't load your notification settings."
            actionLabel="Try again"
            onAction={() => {
              void actions.refresh();
            }}
          />
        ) : (
          <ActivityIndicator
            accessibilityLabel="Loading notification settings"
            color={colors.secondary}
            style={{ margin: spacing.xl }}
          />
        )
      ) : (
        <>
          <View style={{ gap: spacing.sm }}>
            <SectionTitle>Pause notifications</SectionTitle>
            {paused === null ? (
              <Card inset={spacing.lg}>
                {pausePresetValues.map((preset) => (
                  <Pressable
                    key={preset}
                    accessibilityRole="button"
                    accessibilityLabel={`Pause notifications ${pausePresetLabels[preset].toLowerCase()}`}
                    onPress={() => actions.edit({ pausedUntil: pausedUntilOf(preset, Date.now()) })}
                    style={rowStyle}
                  >
                    <AppText style={styles.fill}>{pausePresetLabels[preset]}</AppText>
                  </Pressable>
                ))}
              </Card>
            ) : (
              <Card>
                <View style={[styles.row, { padding: spacing.lg, gap: spacing.md }]}>
                  <AppText style={styles.fill}>{paused}</AppText>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Resume notifications"
                    onPress={() => actions.edit({ pausedUntil: null })}
                    hitSlop={8}
                  >
                    <AppText variant="callout" color="tertiaryInk">
                      Resume
                    </AppText>
                  </Pressable>
                </View>
              </Card>
            )}
          </View>

          <View style={{ gap: spacing.sm }}>
            <SectionTitle>Notify me about</SectionTitle>
            <View accessibilityRole="radiogroup" accessibilityLabel="Notify me about">
              <Card inset={spacing.lg}>
                {notifyAboutValues.map((choice) => {
                  const selected = values.notifyAbout === choice;
                  return (
                    <Pressable
                      key={choice}
                      accessibilityRole="radio"
                      accessibilityLabel={notifyAboutLabels[choice]}
                      accessibilityState={{ checked: selected, selected }}
                      onPress={() => actions.edit({ notifyAbout: choice })}
                      style={rowStyle}
                    >
                      <AppText style={styles.fill}>{notifyAboutLabels[choice]}</AppText>
                      {selected ? (
                        <Check
                          size={18}
                          color={colors.tertiaryInk}
                          strokeWidth={iconStroke.active}
                        />
                      ) : null}
                    </Pressable>
                  );
                })}
              </Card>
            </View>
          </View>

          <View style={{ gap: spacing.sm }}>
            <SectionTitle>How notifications look</SectionTitle>
            <Card inset={spacing.lg}>
              <SwitchRow
                label="Reactions to my messages"
                value={values.notifyReactions}
                onChange={(notifyReactions) => actions.edit({ notifyReactions })}
              />
              <SwitchRow
                label="Show message text"
                detail="Off: only who wrote and where."
                value={values.showMessage}
                onChange={(showMessage) => actions.edit({ showMessage })}
              />
              <SwitchRow
                label="Play a sound"
                value={values.playSound}
                onChange={(playSound) => actions.edit({ playSound })}
              />
            </Card>
          </View>
        </>
      )}

      <View style={{ gap: spacing.sm }}>
        <SectionTitle>On this iPhone</SectionTitle>
        <Card>
          <View style={[styles.column, { padding: spacing.lg, gap: spacing.md }]}>
            <AppText>{pushStatus.message}</AppText>
            {pushStatus.action === null ? null : (
              <Button
                variant="secondary"
                label={pushStatus.action.label}
                onPress={() => {
                  switch (pushStatus.action?.kind) {
                    case "request":
                      void pushActions.requestPermission();
                      return;
                    case "open-settings":
                      void pushActions.openSettings();
                      return;
                    case "retry":
                      void pushActions.retry();
                      return;
                    default:
                      return;
                  }
                }}
              />
            )}
          </View>
        </Card>
        {push.problem === null ? null : (
          <Banner
            tone="problem"
            message={push.problem}
            actionLabel="Dismiss"
            onAction={pushActions.dismissProblem}
          />
        )}
      </View>
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center" },
  row: { flexDirection: "row", alignItems: "center", minHeight: 48 },
  column: { gap: 8 },
  fill: { flex: 1 },
  sectionTitle: { textTransform: "uppercase", letterSpacing: 0.4 },
});

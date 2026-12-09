import {
  isNotificationsPaused,
  type NotifyAbout,
  notifyAboutLabels,
  notifyAboutValues,
  pausePresetLabels,
  pausePresetValues,
} from "@zeke/shared/notifySettings";
import { useRouter } from "expo-router";
import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Switch, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { pauseEndLabel } from "../src/lib/notificationSettingsModel.ts";
import type { PushPermission } from "../src/lib/pushNotifications.ts";
import { useNotificationSettings, usePush } from "../src/state/AppSessionProvider.tsx";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { AppText } from "../src/ui/AppText.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Button } from "../src/ui/Button.tsx";
import { Card } from "../src/ui/Card.tsx";
import { useMinuteClock } from "../src/ui/useMinuteClock.ts";

/** What iOS allows, in the words of the push section. */
const permissionWords: Readonly<Record<PushPermission | "unknown", string>> = {
  granted: "On",
  denied: "Off in iOS Settings",
  undetermined: "Not turned on",
  unknown: "Checking…",
};

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  const { spacing } = useTheme();
  return (
    <View style={{ gap: spacing.sm }}>
      <AppText variant="footnote" color="secondary">
        {title}
      </AppText>
      {children}
    </View>
  );
}

function ChoiceRow({
  label,
  selected,
  disabled,
  onPress,
}: {
  readonly label: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const { colors, spacing } = useTheme();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={{ checked: selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        { padding: spacing.lg, backgroundColor: pressed ? colors.hover : "transparent" },
      ]}
    >
      <AppText style={[styles.fill, selected ? styles.strong : null]}>{label}</AppText>
      {selected ? (
        <AppText variant="headline" color="tertiaryInk">
          ✓
        </AppText>
      ) : null}
    </Pressable>
  );
}

function SwitchRow({
  label,
  hint,
  value,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly hint: string;
  readonly value: boolean;
  readonly disabled: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  const { colors, spacing } = useTheme();
  return (
    <Pressable
      accessible
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => onChange(!value)}
      style={[styles.row, { padding: spacing.lg, gap: spacing.md }]}
    >
      <View style={[styles.fill, { gap: 2 }]} importantForAccessibility="no-hide-descendants">
        <AppText>{label}</AppText>
        <AppText variant="footnote" color="secondary">
          {hint}
        </AppText>
      </View>
      <View pointerEvents="none" importantForAccessibility="no-hide-descendants">
        <Switch
          value={value}
          disabled={disabled}
          onValueChange={onChange}
          trackColor={{ true: colors.tertiary, false: colors.toggleOff }}
        />
      </View>
    </Pressable>
  );
}

/**
 * You › Notifications: a pause for every device of the account, what to be
 * notified about, how a notification looks, and whether this iPhone gets
 * them at all.
 */
export default function NotificationSettingsScreen() {
  const router = useRouter();
  const { colors, spacing } = useTheme();
  const { settings: view, actions } = useNotificationSettings();
  const { push, actions: pushActions } = usePush();
  const now = useMinuteClock();
  const { settings } = view;
  const paused = settings !== null && isNotificationsPaused(settings.pausedUntil, now);
  const editable = settings !== null;

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <View
        style={[
          styles.header,
          { paddingHorizontal: spacing.lg, gap: spacing.md, borderBottomColor: colors.border },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          onPress={() => router.back()}
          hitSlop={12}
        >
          <AppText variant="title" color="secondary">
            ‹
          </AppText>
        </Pressable>
        <AppText variant="headline" style={styles.fill}>
          Notifications
        </AppText>
        {view.saving ? (
          <ActivityIndicator accessibilityLabel="Saving" color={colors.secondary} />
        ) : null}
      </View>

      <ScrollView contentContainerStyle={{ padding: spacing.lg, gap: spacing.xl }}>
        {view.problem === null ? null : (
          <Banner
            tone="problem"
            message={view.problem}
            actionLabel={settings === null ? "Try again" : "Dismiss"}
            onAction={() => {
              if (settings === null) {
                void actions.refresh();
              } else {
                actions.dismissProblem();
              }
            }}
          />
        )}

        {settings === null ? (
          view.problem === null ? (
            <ActivityIndicator
              accessibilityLabel="Loading notification settings"
              color={colors.secondary}
            />
          ) : null
        ) : (
          <>
            <Section title="Pause notifications">
              {paused && settings.pausedUntil !== null ? (
                <Card>
                  <View style={{ padding: spacing.lg, gap: spacing.md }}>
                    <View style={{ gap: 2 }}>
                      <AppText variant="headline">Notifications are paused</AppText>
                      <AppText color="secondary">
                        {`Until ${pauseEndLabel(settings.pausedUntil, now)}, on every device of your account.`}
                      </AppText>
                    </View>
                    <Button
                      variant="secondary"
                      label="Resume notifications"
                      disabled={!editable}
                      onPress={() => void actions.resume()}
                    />
                  </View>
                </Card>
              ) : (
                <Card inset={spacing.lg}>
                  {pausePresetValues.map((preset) => (
                    <Pressable
                      key={preset}
                      accessibilityRole="button"
                      accessibilityLabel={`Pause notifications ${pausePresetLabels[preset].toLowerCase()}`}
                      disabled={!editable}
                      onPress={() => void actions.pause(preset)}
                      style={({ pressed }) => [
                        styles.row,
                        {
                          padding: spacing.lg,
                          backgroundColor: pressed ? colors.hover : "transparent",
                        },
                      ]}
                    >
                      <AppText style={styles.fill}>{pausePresetLabels[preset]}</AppText>
                    </Pressable>
                  ))}
                </Card>
              )}
            </Section>

            <Section title="Notify me about">
              <Card inset={spacing.lg}>
                {notifyAboutValues.map((value: NotifyAbout) => (
                  <ChoiceRow
                    key={value}
                    label={notifyAboutLabels[value]}
                    selected={settings.notifyAbout === value}
                    disabled={!editable}
                    onPress={() => {
                      if (settings.notifyAbout !== value) {
                        void actions.change({ notifyAbout: value });
                      }
                    }}
                  />
                ))}
              </Card>
              <AppText variant="footnote" color="secondary">
                A channel's own setting wins. Change it from the bell in its header.
              </AppText>
            </Section>

            <Section title="How notifications look">
              <Card inset={spacing.lg}>
                <SwitchRow
                  label="Show message preview"
                  hint="Off: a notification says only who wrote and where."
                  value={settings.showMessage}
                  disabled={!editable}
                  onChange={(showMessage) => void actions.change({ showMessage })}
                />
                <SwitchRow
                  label="Play sound"
                  hint="Off: notifications arrive silently."
                  value={settings.playSound}
                  disabled={!editable}
                  onChange={(playSound) => void actions.change({ playSound })}
                />
                <SwitchRow
                  label="Reactions to my messages"
                  hint="Notify me when someone reacts to something I wrote."
                  value={settings.notifyReactions}
                  disabled={!editable}
                  onChange={(notifyReactions) => void actions.change({ notifyReactions })}
                />
              </Card>
            </Section>
          </>
        )}

        <Section title="Push notifications on this iPhone">
          <Card>
            <View style={{ padding: spacing.lg, gap: spacing.md }}>
              <View style={styles.row}>
                <AppText style={styles.fill}>Notifications</AppText>
                <AppText color="secondary">
                  {push.permission === "granted" && !push.registered
                    ? push.enabling
                      ? "Turning on…"
                      : "Not registered"
                    : permissionWords[push.permission]}
                </AppText>
              </View>
              {push.permission === "undetermined" ? (
                <Button
                  label="Enable push notifications"
                  busy={push.enabling}
                  onPress={() => void pushActions.enablePush()}
                />
              ) : null}
              {push.permission === "granted" && !push.registered ? (
                <Button
                  variant="secondary"
                  label="Try again"
                  busy={push.enabling}
                  onPress={() => void pushActions.enablePush()}
                />
              ) : null}
              {push.permission === "denied" ? (
                <>
                  <AppText variant="footnote" color="secondary">
                    Turn on notifications for Zeke in iOS Settings to get them on this iPhone.
                  </AppText>
                  <Button
                    variant="secondary"
                    label="Open iOS Settings"
                    onPress={() => {
                      void pushActions.openSettings();
                    }}
                  />
                </>
              ) : null}
              {push.problem !== null && push.permission !== "denied" ? (
                <Banner
                  tone="problem"
                  message={push.problem}
                  actionLabel="Dismiss"
                  onAction={pushActions.dismissProblem}
                />
              ) : null}
            </View>
          </Card>
        </Section>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 52,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  row: { flexDirection: "row", alignItems: "center" },
  strong: { fontWeight: "600" },
});

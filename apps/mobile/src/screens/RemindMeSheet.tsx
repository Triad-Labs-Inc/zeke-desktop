import { useState } from "react";
import { Pressable, StyleSheet, TextInput, View } from "react-native";
import { timeLabel } from "../lib/messageModel.ts";
import { shortDayLabel } from "../lib/pinsModel.ts";
import {
  customReminderCheck,
  defaultCustomReminder,
  reminderAllowed,
  reminderInstant,
  reminderPresets,
} from "../lib/savedItemsModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Button } from "../ui/Button.tsx";
import { CompactSheet } from "../ui/CompactSheet.tsx";
import { Divider } from "../ui/Divider.tsx";
import { AlarmClock, BellOff, Bookmark, ChevronRight, Clock, type Icon } from "../ui/icons.ts";

/**
 * "Remind me about this": the quick choices (in 20 minutes, in an hour,
 * tomorrow morning, next Monday), a custom date and time, and, as fits
 * where it opened, Remove reminder (an item that has one) or Save without
 * reminder (a message not saved yet). A choice the server would refuse
 * (`savedReminderProblemOf`) is greyed out; the custom time says why. The
 * custom fields start fresh, at the next whole hour, every time it opens.
 */
export function RemindMeSheet({
  visible,
  subtitle,
  now,
  onClose,
  onDismiss,
  onPick,
  onRemove,
  onSaveWithout,
}: {
  readonly visible: boolean;
  /** What the reminder is about: "Ada Lovelace in #design". */
  readonly subtitle?: string;
  /** The phone's clock. */
  readonly now: () => number;
  readonly onClose: () => void;
  readonly onDismiss?: () => void;
  /** A reminder was chosen, as an ISO 8601 instant in UTC. */
  readonly onPick: (remindAt: string) => void;
  /** Offered while the item has a reminder. */
  readonly onRemove?: () => void;
  /** Offered for a message not saved yet. */
  readonly onSaveWithout?: () => void;
}) {
  const { colors, spacing, typography } = useTheme();
  const [custom, setCustom] = useState(false);
  const [day, setDay] = useState("");
  const [time, setTime] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [openedAt, setOpenedAt] = useState(() => now());
  const [wasVisible, setWasVisible] = useState(false);
  // Fresh every time it opens: the choices from now, the custom fields at the next whole hour.
  if (visible && !wasVisible) {
    const opened = now();
    const start = defaultCustomReminder(new Date(opened));
    setWasVisible(true);
    setOpenedAt(opened);
    setCustom(false);
    setDay(start.day);
    setTime(start.time);
    setProblem(null);
  } else if (!visible && wasVisible) {
    setWasVisible(false);
  }

  const pick = (remindAt: string) => {
    onClose();
    onPick(remindAt);
  };

  const setCustomReminder = () => {
    const check = customReminderCheck(day, time, now());
    if (!check.ok) {
      setProblem(check.problem);
      return;
    }
    pick(check.remindAt);
  };

  const opened = new Date(openedAt);

  return (
    <CompactSheet
      visible={visible}
      title="Remind me"
      {...(subtitle === undefined ? {} : { subtitle })}
      onClose={onClose}
      {...(onDismiss === undefined ? {} : { onDismiss })}
    >
      <View style={[styles.list, { borderColor: colors.border }]}>
        {reminderPresets.map((preset, index) => {
          const at = preset.at(opened);
          const remindAt = reminderInstant(at);
          const allowed = reminderAllowed(remindAt, openedAt);
          const detail =
            preset.hint ?? `${shortDayLabel(at.getTime(), openedAt)}, ${timeLabel(at.getTime())}`;
          return (
            <View key={preset.key}>
              {index === 0 ? null : <Divider inset={52} />}
              <Choice
                Glyph={Clock}
                label={preset.label}
                detail={detail}
                disabled={!allowed}
                onPress={() => pick(remindAt)}
              />
            </View>
          );
        })}
        <Divider inset={52} />
        <Choice
          Glyph={AlarmClock}
          label="Custom date & time…"
          expanded={custom}
          onPress={() => {
            setCustom((open) => !open);
            setProblem(null);
          }}
        />
      </View>

      {custom ? (
        <View style={{ gap: spacing.sm }}>
          <View style={[styles.fields, { gap: spacing.sm }]}>
            <View style={[styles.field, { gap: spacing.xs }]}>
              <AppText variant="caption" color="secondary">
                Date
              </AppText>
              <TextInput
                accessibilityLabel="Reminder date, year month day"
                value={day}
                onChangeText={(text) => {
                  setDay(text);
                  setProblem(null);
                }}
                placeholder="2026-12-31"
                placeholderTextColor={colors.secondary}
                keyboardType="numbers-and-punctuation"
                autoCorrect={false}
                maxLength={10}
                style={[
                  typography.body,
                  styles.input,
                  {
                    color: colors.onSurface,
                    borderColor: colors.border,
                    backgroundColor: colors.surfacePaper,
                  },
                ]}
              />
            </View>
            <View style={[styles.field, { gap: spacing.xs }]}>
              <AppText variant="caption" color="secondary">
                Time
              </AppText>
              <TextInput
                accessibilityLabel="Reminder time, 24-hour hours and minutes"
                value={time}
                onChangeText={(text) => {
                  setTime(text);
                  setProblem(null);
                }}
                placeholder="09:00"
                placeholderTextColor={colors.secondary}
                keyboardType="numbers-and-punctuation"
                autoCorrect={false}
                maxLength={5}
                returnKeyType="done"
                onSubmitEditing={setCustomReminder}
                style={[
                  typography.body,
                  styles.input,
                  {
                    color: colors.onSurface,
                    borderColor: colors.border,
                    backgroundColor: colors.surfacePaper,
                  },
                ]}
              />
            </View>
          </View>
          {problem === null ? null : (
            <AppText variant="footnote" color="problem">
              {problem}
            </AppText>
          )}
          <Button label="Set reminder" onPress={setCustomReminder} />
        </View>
      ) : null}

      {onRemove === undefined && onSaveWithout === undefined ? null : (
        <View style={[styles.list, { borderColor: colors.border }]}>
          {onRemove === undefined ? null : (
            <Choice
              Glyph={BellOff}
              label="Remove reminder"
              onPress={() => {
                onClose();
                onRemove();
              }}
            />
          )}
          {onRemove !== undefined && onSaveWithout !== undefined ? <Divider inset={52} /> : null}
          {onSaveWithout === undefined ? null : (
            <Choice
              Glyph={Bookmark}
              label="Save without reminder"
              onPress={() => {
                onClose();
                onSaveWithout();
              }}
            />
          )}
        </View>
      )}
    </CompactSheet>
  );
}

function Choice({
  Glyph,
  label,
  detail,
  disabled = false,
  expanded,
  onPress,
}: {
  readonly Glyph: Icon;
  readonly label: string;
  readonly detail?: string;
  readonly disabled?: boolean;
  readonly expanded?: boolean;
  readonly onPress: () => void;
}) {
  const { colors, spacing } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={detail === undefined ? label : `${label}, ${detail}`}
      accessibilityState={{ disabled, ...(expanded === undefined ? {} : { expanded }) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.choice,
        {
          paddingHorizontal: spacing.lg,
          gap: spacing.md,
          backgroundColor: pressed ? colors.hover : "transparent",
          opacity: disabled ? 0.45 : 1,
        },
      ]}
    >
      <Glyph size={20} color={colors.secondary} strokeWidth={iconStroke.regular} />
      <AppText style={styles.fill} numberOfLines={1}>
        {label}
      </AppText>
      {detail === undefined ? null : (
        <AppText variant="footnote" color="secondary" numberOfLines={1}>
          {detail}
        </AppText>
      )}
      {expanded === undefined ? null : (
        <ChevronRight
          size={16}
          color={colors.secondary}
          strokeWidth={iconStroke.chevron}
          style={expanded ? styles.turned : null}
        />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  list: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  choice: { flexDirection: "row", alignItems: "center", minHeight: 50 },
  fill: { flex: 1 },
  fields: { flexDirection: "row" },
  field: { flex: 1 },
  input: {
    minHeight: 44,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 12,
  },
  turned: { transform: [{ rotate: "90deg" }] },
});

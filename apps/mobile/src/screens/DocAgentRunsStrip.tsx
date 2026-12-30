import {
  docAgentRunLine,
  type DocAgentRunShown,
  type DocAgentRunsView,
  docAgentShowWords,
} from "@zeke/shared/docAgentRunsView";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { timeLabel } from "../lib/messageModel.ts";
import { shortDayLabel } from "../lib/pinsModel.ts";
import type { DocAgentRunsLink } from "../state/docAgentRunsLink.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { X } from "../ui/icons.ts";

/**
 * What agents changed in the open doc of any kind in a Space, under its header
 * as on the desktop: a line for each of their turns, with Show changes, Undo for those
 * who may edit, and a Close that is this person's alone.
 */
export function DocAgentRunsStrip({
  view,
  agentRuns,
  viewerId,
  canUndo,
  now,
}: {
  readonly view: DocAgentRunsView;
  readonly agentRuns: DocAgentRunsLink;
  readonly viewerId: string;
  readonly canUndo: boolean;
  readonly now: number;
}) {
  const { colors } = useTheme();
  if (view.runs.length === 0) return null;
  return (
    <ScrollView
      // Undo and Show it work at the first tap, also while a cell is typed in.
      keyboardShouldPersistTaps="handled"
      style={[
        styles.strip,
        { backgroundColor: colors.surfacePaper, borderBottomColor: colors.border },
      ]}
    >
      {view.runs.map((run) => (
        <RunLine
          key={run.id}
          run={run}
          line={docAgentRunLine(run, viewerId)}
          when={whenLabel(Date.parse(run.changedAt), now)}
          isOpen={run.id === view.openRunId}
          isBusy={view.busyRunId !== null}
          canUndo={canUndo}
          problem={view.problem?.runId === run.id ? view.problem.message : null}
          agentRuns={agentRuns}
        />
      ))}
    </ScrollView>
  );
}

/** The time of something of today, else its day. */
const whenLabel = (at: number, now: number): string => {
  const day = shortDayLabel(at, now);
  return day === "Today" ? timeLabel(at) : day;
};

function RunLine({
  run,
  line,
  when,
  isOpen,
  isBusy,
  canUndo,
  problem,
  agentRuns,
}: {
  readonly run: DocAgentRunShown;
  readonly line: string;
  readonly when: string;
  readonly isOpen: boolean;
  readonly isBusy: boolean;
  readonly canUndo: boolean;
  readonly problem: string | null;
  readonly agentRuns: DocAgentRunsLink;
}) {
  const { colors } = useTheme();
  const showWords = docAgentShowWords(run, isOpen);
  const hasUndo = canUndo && run.undone === null;
  return (
    <View style={styles.line}>
      <View accessibilityLiveRegion="polite" style={styles.words}>
        <AppText variant="callout">
          <AppText variant="callout" style={styles.strong}>
            {line}
          </AppText>
          {run.undone === null ? (
            <AppText variant="callout" color="secondary">
              {`  ${when}`}
            </AppText>
          ) : null}
        </AppText>
        {problem === null ? null : (
          <View accessibilityRole="alert">
            <AppText variant="footnote" color="problem">
              {problem}
            </AppText>
          </View>
        )}
        {showWords === null && !hasUndo ? null : (
          <View style={styles.actions}>
            {showWords === null ? null : (
              <Action
                label={showWords}
                isDisabled={false}
                onPress={() => agentRuns.show(isOpen ? null : run.id)}
              />
            )}
            {hasUndo ? (
              <Action label="Undo" isDisabled={isBusy} onPress={() => agentRuns.undo(run.id)} />
            ) : null}
          </View>
        )}
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Close"
        accessibilityState={{ disabled: isBusy }}
        disabled={isBusy}
        onPress={() => agentRuns.dismiss(run.id)}
        style={styles.close}
      >
        <X size={18} color={colors.secondary} strokeWidth={iconStroke.strong} />
      </Pressable>
    </View>
  );
}

function Action({
  label,
  isDisabled,
  onPress,
}: {
  readonly label: string;
  readonly isDisabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: isDisabled }}
      disabled={isDisabled}
      onPress={onPress}
      style={styles.action}
    >
      <AppText variant="callout" color={isDisabled ? "disabled" : "secondary"}>
        {label}
      </AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  // Two lines at the usual text size, then it scrolls: the doc stays the most of the screen.
  strip: { flexGrow: 0, flexShrink: 0, maxHeight: 176, borderBottomWidth: 1 },
  line: { flexDirection: "row", paddingLeft: 16 },
  words: { flex: 1, minWidth: 0, paddingTop: 11 },
  strong: { fontWeight: "600" },
  actions: { flexDirection: "row", gap: 20 },
  action: { minHeight: 44, justifyContent: "center" },
  close: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
});

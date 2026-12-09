import { useEffect, useRef, useState } from "react";
import { Alert, Pressable, StyleSheet, TextInput, View } from "react-native";
import {
  activeMention,
  broadcastQuestion,
  broadcastToAsk,
  insertMention,
  type MentionCandidate,
  type MentionOption,
  mentionOptions,
  type PickedPerson,
  picksWritten,
  restoreDraftPicks,
  toSentText,
} from "../lib/mentionPicker.ts";
import type { ActionResult } from "../state/workspaceController.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";
import { MentionPicker } from "./MentionPicker.tsx";

/** A message being edited in the box: its text as typed, with its mentions as picked names. */
export interface ComposerEdit {
  readonly messageId: string;
  readonly text: string;
  readonly picked: ReadonlyArray<PickedPerson>;
  /** The text as saved, so a broadcast it already counted asks nothing again. */
  readonly savedText: string;
}

/** How long the picker waits after a key before it searches Slack's people. */
const slackSearchDelayMillis = 250;

/**
 * The message box: a growing text field that keeps its draft, the `@`
 * picker above it, the Editing banner, and in a thread the "Also send to
 * #channel" choice. What it sends is `toSentText`'s: each picked name as
 * its person's token, nothing else changed.
 */
export function MessageComposer({
  draft,
  placeholder,
  candidates,
  inChannel,
  channelName,
  peopleInChannel,
  alsoSendLabel,
  editing,
  onChangeDraft,
  onSend,
  onSaveEdit,
  onCancelEdit,
  onSearchSlack,
}: {
  /** The saved draft, or `null` until it was read. */
  readonly draft: string | null;
  readonly placeholder: string;
  readonly candidates: ReadonlyArray<MentionCandidate>;
  /** A channel, not a conversation: `@channel` and `@here` count. */
  readonly inChannel: boolean;
  readonly channelName: string;
  readonly peopleInChannel: number;
  /** In a thread: the words of the "Also send to the channel" choice. */
  readonly alsoSendLabel?: string;
  readonly editing: ComposerEdit | null;
  readonly onChangeDraft: (text: string) => void;
  readonly onSend: (sentText: string, alsoInChannel: boolean) => Promise<ActionResult>;
  readonly onSaveEdit: (messageId: string, sentText: string) => Promise<ActionResult>;
  readonly onCancelEdit: () => void;
  readonly onSearchSlack?: (query: string) => void;
}) {
  const { colors, radii, spacing, typography } = useTheme();
  const [restored, setRestored] = useState(false);
  const [restoredDraft, setRestoredDraft] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [picked, setPicked] = useState<ReadonlyArray<PickedPerson>>([]);
  const [caret, setCaret] = useState(0);
  const [forcedCaret, setForcedCaret] = useState<number | undefined>(undefined);
  const [alsoSend, setAlsoSend] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const latestText = useRef(text);

  // The draft read from the cache fills the box once.
  if (!restored && draft !== null) {
    setRestored(true);
    setText(draft);
    setRestoredDraft(draft);
    setPicked(picksWritten(draft, candidates));
  }

  // Entering or leaving the Editing state swaps what the box holds.
  const nextEditingId = editing?.messageId ?? null;
  if (nextEditingId !== editingId) {
    setEditingId(nextEditingId);
    setProblem(null);
    if (editing !== null) {
      setText(editing.text);
      setPicked(editing.picked);
    } else {
      setText(draft ?? "");
      setRestoredDraft(draft ?? "");
      setPicked(picksWritten(draft ?? "", candidates));
    }
  }

  // Derive restored-draft mentions from the latest candidates so names loaded
  // asynchronously (channel members, Slack people) still become mention tokens on send.
  const effectivePicked =
    editing !== null ? picked : restoreDraftPicks(restoredDraft, text, picked, candidates);

  const active = activeMention(text, caret);
  const options =
    active === undefined
      ? []
      : mentionOptions({ query: active.query, candidates, inChannel, peopleInChannel });
  const query = active?.query;

  useEffect(() => {
    const wanted = query?.trim() ?? "";
    const timer =
      onSearchSlack === undefined || wanted === ""
        ? undefined
        : setTimeout(() => onSearchSlack(wanted), slackSearchDelayMillis);
    return () => clearTimeout(timer);
  }, [query, onSearchSlack]);

  const change = (next: string) => {
    latestText.current = next;
    setText(next);
    setProblem(null);
    if (next === "") {
      setRestoredDraft(null);
    }
    setPicked((current) => picksWritten(next, current));
    if (editing === null) {
      onChangeDraft(next);
    }
  };

  const pick = (option: MentionOption) => {
    if (active === undefined) {
      return;
    }
    const inserted = insertMention(text, active, option);
    change(inserted.text);
    const person = inserted.picked;
    if (person !== null) {
      setPicked((current) => [...current, person]);
    }
    setCaret(inserted.caret);
    setForcedCaret(inserted.caret);
  };

  const finish = async (work: Promise<ActionResult>, submittedText: string) => {
    setBusy(true);
    const result = await work;
    setBusy(false);
    if (!result.ok) {
      setProblem(result.problem);
      return;
    }
    setProblem(null);
    if (editing === null && latestText.current === submittedText) {
      latestText.current = "";
      setText("");
      setPicked([]);
      setRestoredDraft(null);
      setAlsoSend(false);
    }
  };

  const submit = () => {
    if (text.trim() === "" || busy) {
      return;
    }
    const submittedText = text;
    latestText.current = submittedText;
    const sentText = toSentText(text, effectivePicked, inChannel);
    const isPlainReply = alsoSendLabel !== undefined && !alsoSend;
    const go = () => {
      void finish(
        editing === null ? onSend(sentText, alsoSend) : onSaveEdit(editing.messageId, sentText),
        submittedText,
      );
    };
    const broadcast = broadcastToAsk({
      sentText,
      peopleInChannel,
      isPlainReply,
      ...(editing === null ? {} : { savedText: editing.savedText }),
    });
    if (broadcast === undefined) {
      go();
      return;
    }
    Alert.alert(`Notify @${broadcast}?`, broadcastQuestion(broadcast, peopleInChannel), [
      { text: "Cancel", style: "cancel" },
      { text: editing === null ? "Send" : "Save", onPress: go },
    ]);
  };

  const canSubmit = text.trim() !== "" && !busy;
  return (
    <View style={{ gap: spacing.xs, paddingBottom: spacing.sm }}>
      <MentionPicker
        options={options}
        channelName={channelName}
        peopleInChannel={peopleInChannel}
        onPick={pick}
      />
      {editing === null ? null : (
        <View style={[styles.row, { paddingHorizontal: spacing.lg, gap: spacing.md }]}>
          <AppText variant="footnote" color="tertiaryInk" style={styles.fill}>
            Editing message
          </AppText>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: busy }}
            disabled={busy}
            onPress={onCancelEdit}
            hitSlop={8}
          >
            <AppText variant="footnote" color="secondary">
              Cancel
            </AppText>
          </Pressable>
        </View>
      )}
      {problem === null ? null : (
        <View accessibilityRole="alert" style={{ paddingHorizontal: spacing.lg }}>
          <AppText variant="footnote" color="problem">
            {problem}
          </AppText>
        </View>
      )}
      {alsoSendLabel === undefined || editing !== null ? null : (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: alsoSend, disabled: busy }}
          disabled={busy}
          onPress={() => setAlsoSend(!alsoSend)}
          style={[styles.row, { paddingHorizontal: spacing.lg, gap: spacing.sm }]}
        >
          <View
            style={[
              styles.box,
              {
                borderColor: alsoSend ? colors.tertiary : colors.secondary,
                backgroundColor: alsoSend ? colors.tertiary : "transparent",
                borderRadius: radii.sm / 2,
              },
            ]}
          >
            {alsoSend ? (
              <AppText variant="caption" style={{ color: colors.primaryForeground }}>
                ✓
              </AppText>
            ) : null}
          </View>
          <AppText variant="footnote" color="secondary">
            {alsoSendLabel}
          </AppText>
        </Pressable>
      )}
      <View style={[styles.row, styles.bottom, { paddingHorizontal: spacing.sm, gap: spacing.sm }]}>
        <TextInput
          accessibilityLabel={placeholder}
          value={text}
          onChangeText={change}
          onSelectionChange={(event) => {
            setCaret(event.nativeEvent.selection.end);
            setForcedCaret(undefined);
          }}
          {...(forcedCaret === undefined
            ? {}
            : { selection: { start: forcedCaret, end: forcedCaret } })}
          placeholder={placeholder}
          placeholderTextColor={colors.secondary}
          multiline
          style={[
            styles.input,
            typography.body,
            {
              color: colors.onSurface,
              backgroundColor: colors.surface,
              borderColor: colors.border,
              borderRadius: radii.lg,
              paddingHorizontal: spacing.md,
            },
          ]}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={editing === null ? "Send" : "Save"}
          accessibilityState={{ disabled: !canSubmit, busy }}
          disabled={!canSubmit}
          onPress={submit}
          style={[
            styles.send,
            {
              backgroundColor: canSubmit ? colors.primary : colors.surfaceMuted,
              borderRadius: radii.lg,
              paddingHorizontal: spacing.md,
            },
          ]}
        >
          <AppText
            variant="callout"
            style={{ color: canSubmit ? colors.primaryForeground : colors.secondary }}
          >
            {editing === null ? "Send" : "Save"}
          </AppText>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  row: { flexDirection: "row", alignItems: "center" },
  bottom: { alignItems: "flex-end" },
  input: {
    flex: 1,
    minHeight: 40,
    maxHeight: 140,
    paddingTop: 9,
    paddingBottom: 9,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  send: { minHeight: 40, justifyContent: "center" },
  box: {
    width: 18,
    height: 18,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
});

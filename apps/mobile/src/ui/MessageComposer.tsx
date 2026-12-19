import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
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
import type { StagedUpload } from "../state/uploadController.ts";
import type { ActionResult } from "../state/workspaceController.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { showActionMenu } from "./actionMenu.ts";
import { AppText } from "./AppText.tsx";
import { AttachmentChips } from "./AttachmentChips.tsx";
import { ArrowUp, Check, Plus } from "./icons.ts";
import { MentionPicker } from "./MentionPicker.tsx";

/** A message being edited in the box: its text as typed, with its mentions as picked names. */
export interface ComposerEdit {
  readonly messageId: string;
  readonly text: string;
  readonly picked: ReadonlyArray<PickedPerson>;
  /** The text as saved, so a broadcast it already counted asks nothing again. */
  readonly savedText: string;
}

/** Text handed into the composer from outside (such as an incoming share from another app). */
export interface ComposerPrefill {
  readonly key: number;
  readonly text: string;
}

/** Where a file is attached from. */
export type AttachSource = "library" | "camera" | "files";

/** The files of the box (`useAttachments`): what is attached, and what the box can do with them. */
export interface ComposerAttachments {
  readonly staged: ReadonlyArray<StagedUpload>;
  /** Why the last pick or attach did not take every file, or `null`. */
  readonly problem: string | null;
  readonly onAttach: (source: AttachSource) => void;
  readonly onRemove: (id: string) => void;
  readonly onRetry: (id: string) => void;
  readonly onDismissProblem: () => void;
}

const attachChoices: ReadonlyArray<{ readonly label: string; readonly source: AttachSource }> = [
  { label: "Photo library", source: "library" },
  { label: "Take photo", source: "camera" },
  { label: "Choose file", source: "files" },
];

/** How long the picker waits after a key before it searches Slack's people. */
const slackSearchDelayMillis = 250;

/** How long rapid typing waits before persisting the draft to SQLite. */
const draftSaveDelayMillis = 250;

/**
 * Longest a continuous typing burst may defer a draft flush. Kept well below
 * `liveTypingRepeatSeconds` (3s) so typing indicators renew before the 6s
 * expiry even when the person types without pausing.
 */
const draftMaxWaitMillis = 1500;

/**
 * The message box: one floating pill of `+`, a growing text field that
 * keeps its draft, and a round Send, with the `@` picker, the Editing
 * banner, and in a thread the "Also send to #channel" choice above it. What it sends is `toSentText`'s: each picked name as
 * its person's token, nothing else changed. With `attachments`, a `+`
 * opens Photo library, Take photo and Choose file; the files ride above
 * the field while they upload, and a message may be files alone. Send
 * waits until every file is ready.
 */
export function MessageComposer({
  draft,
  prefill = null,
  onPrefillApplied,
  placeholder,
  candidates,
  inChannel,
  channelName,
  peopleInChannel,
  alsoSendLabel,
  editing,
  attachments,
  onChangeDraft,
  onSend,
  onSaveEdit,
  onCancelEdit,
  onSearchSlack,
}: {
  /** The saved draft, or `null` until it was read. */
  readonly draft: string | null;
  /** External text to replace the composer's value once per `key` (e.g. a share handoff). */
  readonly prefill?: ComposerPrefill | null;
  /** Called once `prefill` has been applied so the parent can clear it across remounts. */
  readonly onPrefillApplied?: (key: number) => void;
  readonly placeholder: string;
  readonly candidates: ReadonlyArray<MentionCandidate>;
  /** A channel, not a conversation: `@channel` and `@here` count. */
  readonly inChannel: boolean;
  readonly channelName: string;
  readonly peopleInChannel: number;
  /** In a thread: the words of the "Also send to the channel" choice. */
  readonly alsoSendLabel?: string;
  readonly editing: ComposerEdit | null;
  /** The box's files; missing where files cannot be attached. */
  readonly attachments?: ComposerAttachments;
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
  const [prefillKey, setPrefillKey] = useState<number | null>(null);
  const latestText = useRef(text);
  const sending = useRef(false);
  const onChangeDraftRef = useRef(onChangeDraft);
  useLayoutEffect(() => {
    onChangeDraftRef.current = onChangeDraft;
  });
  const pendingDraftRef = useRef<string | null>(null);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastDraftFlushAtRef = useRef(Number.NEGATIVE_INFINITY);

  const flushPendingDraft = useCallback(() => {
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    const pending = pendingDraftRef.current;
    if (pending !== null) {
      pendingDraftRef.current = null;
      lastDraftFlushAtRef.current = Date.now();
      onChangeDraftRef.current(pending);
    }
  }, []);

  const cancelPendingDraft = useCallback(() => {
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    pendingDraftRef.current = null;
    lastDraftFlushAtRef.current = Number.NEGATIVE_INFINITY;
  }, []);

  // Flush in `useLayoutEffect` so unmount runs strictly before parent `useEffect`
  // cleanups (`controller.stop()` sets `binding = null`), keeping final keystrokes
  // persisted and avoiding a dangling `Typing: true` after `stopTyping()`.
  useLayoutEffect(() => flushPendingDraft, [flushPendingDraft]);

  useLayoutEffect(() => {
    if (editing !== null) {
      flushPendingDraft();
    }
  }, [editing, flushPendingDraft]);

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

  // External prefill (such as a share handed off to this channel) applies once per key.
  if (editing === null && prefill !== null && prefill.key !== prefillKey) {
    setPrefillKey(prefill.key);
    setRestored(true);
    setText(prefill.text);
    setRestoredDraft(prefill.text);
    setPicked(picksWritten(prefill.text, candidates));
    setCaret(prefill.text.length);
    setForcedCaret(prefill.text.length);
    setProblem(null);
  }

  // Cancel any pending debounced draft synchronously at commit so an older timer
  // cannot fire and overwrite the newly applied share prefill.
  useLayoutEffect(() => {
    if (prefill !== null && prefillKey === prefill.key) {
      cancelPendingDraft();
    }
  }, [prefill, prefillKey, cancelPendingDraft]);

  // Clear the parent's prefill once applied so remounting the composer (e.g.
  // returning from a conversation's Docs tab) never replays an older share.
  useEffect(() => {
    if (prefill !== null && prefillKey === prefill.key) {
      onPrefillApplied?.(prefill.key);
    }
  }, [prefill, prefillKey, onPrefillApplied]);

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
      if (next.trim() === "") {
        cancelPendingDraft();
        onChangeDraftRef.current(next);
      } else {
        const now = Date.now();
        const elapsed = now - lastDraftFlushAtRef.current;
        if (elapsed < 0 || elapsed >= draftMaxWaitMillis) {
          // Flush immediately on the first keystroke and whenever a continuous
          // burst reaches `draftMaxWaitMillis` so typing notices start and renew
          // reliably without per-keystroke SQLite writes.
          if (draftTimerRef.current !== null) {
            clearTimeout(draftTimerRef.current);
            draftTimerRef.current = null;
          }
          pendingDraftRef.current = null;
          lastDraftFlushAtRef.current = now;
          onChangeDraftRef.current(next);
        } else {
          pendingDraftRef.current = next;
          if (draftTimerRef.current !== null) {
            clearTimeout(draftTimerRef.current);
          }
          const delay = Math.min(draftSaveDelayMillis, draftMaxWaitMillis - elapsed);
          draftTimerRef.current = setTimeout(flushPendingDraft, delay);
        }
      }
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

  const finish = async (
    work: () => Promise<ActionResult>,
    submittedText: string,
    droppedDraft: string | null,
  ) => {
    // `busy` lands on the next render: two taps in one frame must not send twice.
    if (sending.current) {
      return;
    }
    sending.current = true;
    setBusy(true);
    const result = await work().finally(() => {
      sending.current = false;
    });
    setBusy(false);
    if (!result.ok) {
      setProblem(result.problem);
      if (
        editing === null &&
        droppedDraft !== null &&
        pendingDraftRef.current === null &&
        latestText.current === submittedText
      ) {
        // Re-persist the pending draft skipped right before the failed send.
        lastDraftFlushAtRef.current = Date.now();
        onChangeDraftRef.current(droppedDraft);
      }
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

  const staged = editing === null ? (attachments?.staged ?? []) : [];
  const filesReady = staged.every((upload) => upload.status === "ready");
  const hasContent = text.trim() !== "" || (staged.length > 0 && editing === null);

  const submit = () => {
    if (!hasContent || !filesReady || busy || sending.current) {
      return;
    }
    const submittedText = text;
    latestText.current = submittedText;
    const sentText = toSentText(text, effectivePicked, inChannel);
    const isPlainReply = alsoSendLabel !== undefined && !alsoSend;
    const go = () => {
      const droppedDraft = editing === null ? pendingDraftRef.current : null;
      if (editing === null) {
        // Drop any debounced draft save so it cannot race with `onSend` clearing the draft.
        cancelPendingDraft();
      }
      void finish(
        () =>
          editing === null ? onSend(sentText, alsoSend) : onSaveEdit(editing.messageId, sentText),
        submittedText,
        droppedDraft,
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

  const canSubmit = hasContent && filesReady && !busy;
  const waitingOnFiles = staged.length > 0 && !filesReady;

  const chooseAttachment = () => {
    if (attachments === undefined) {
      return;
    }
    showActionMenu(
      "Attach",
      attachChoices.map((choice) => ({
        label: choice.label,
        onPress: () => attachments.onAttach(choice.source),
      })),
    );
  };
  return (
    <View style={{ gap: spacing.xs }}>
      <MentionPicker
        options={options}
        channelName={channelName}
        peopleInChannel={peopleInChannel}
        onPick={pick}
      />
      {editing === null ? null : (
        <View style={[styles.row, { paddingHorizontal: spacing.gutter, gap: spacing.md }]}>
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
        <View accessibilityRole="alert" style={{ paddingHorizontal: spacing.gutter }}>
          <AppText variant="footnote" color="problem">
            {problem}
          </AppText>
        </View>
      )}
      {attachments === undefined || attachments.problem === null || editing !== null ? null : (
        <View
          accessibilityRole="alert"
          style={[styles.row, { paddingHorizontal: spacing.gutter, gap: spacing.md }]}
        >
          <AppText variant="footnote" color="problem" style={styles.fill}>
            {attachments.problem}
          </AppText>
          <Pressable accessibilityRole="button" onPress={attachments.onDismissProblem} hitSlop={8}>
            <AppText variant="footnote" color="secondary">
              Dismiss
            </AppText>
          </Pressable>
        </View>
      )}
      {attachments === undefined || editing !== null ? null : (
        <AttachmentChips
          uploads={attachments.staged}
          onRemove={attachments.onRemove}
          onRetry={attachments.onRetry}
        />
      )}
      {waitingOnFiles && staged.some((upload) => upload.status === "uploading") ? (
        <View style={{ paddingHorizontal: spacing.gutter }}>
          <AppText variant="caption" color="secondary">
            Send is ready once your files finish uploading.
          </AppText>
        </View>
      ) : null}
      {alsoSendLabel === undefined || editing !== null ? null : (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: alsoSend, disabled: busy }}
          disabled={busy}
          onPress={() => setAlsoSend(!alsoSend)}
          style={[styles.row, { paddingHorizontal: spacing.gutter, gap: spacing.sm }]}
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
              <Check size={12} color={colors.primaryForeground} strokeWidth={iconStroke.checkbox} />
            ) : null}
          </View>
          <AppText variant="footnote" color="secondary">
            {alsoSendLabel}
          </AppText>
        </Pressable>
      )}
      <View
        style={[
          styles.pill,
          {
            backgroundColor: colors.surface,
            borderColor: colors.border,
            marginHorizontal: spacing.gutter,
          },
        ]}
      >
        {attachments === undefined || editing !== null ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Attach"
            accessibilityHint="Adds a photo, takes one, or chooses a file"
            accessibilityState={{ disabled: busy }}
            disabled={busy}
            hitSlop={4}
            onPress={chooseAttachment}
            style={({ pressed }) => [
              styles.round,
              { backgroundColor: pressed ? colors.hover : colors.surfaceMuted },
            ]}
          >
            <Plus size={20} color={colors.secondary} strokeWidth={iconStroke.regular} />
          </Pressable>
        )}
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
          style={[styles.input, typography.body, { color: colors.onSurface }]}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={editing === null ? "Send" : "Save"}
          accessibilityState={{ disabled: !canSubmit, busy }}
          disabled={!canSubmit}
          hitSlop={4}
          onPress={submit}
          style={[
            styles.round,
            { backgroundColor: canSubmit ? colors.primary : colors.surfaceMuted },
          ]}
        >
          {editing === null ? (
            <ArrowUp
              size={18}
              color={canSubmit ? colors.primaryForeground : colors.disabled}
              strokeWidth={iconStroke.strong}
            />
          ) : (
            <Check
              size={18}
              color={canSubmit ? colors.primaryForeground : colors.disabled}
              strokeWidth={iconStroke.strong}
            />
          )}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  row: { flexDirection: "row", alignItems: "center" },
  pill: {
    flexDirection: "row",
    alignItems: "flex-end",
    minHeight: 50,
    borderRadius: 25,
    borderWidth: 1,
    marginTop: 6,
    marginBottom: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 6,
    shadowColor: "#000000",
    shadowOpacity: 0.06,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 3,
  },
  input: {
    flex: 1,
    minHeight: 36,
    maxHeight: 130,
    paddingTop: 7,
    paddingBottom: 7,
    paddingHorizontal: 6,
  },
  round: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  box: {
    width: 18,
    height: 18,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
});

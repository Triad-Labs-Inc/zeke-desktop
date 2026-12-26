import { useEffect, useRef, useState, useSyncExternalStore } from "react";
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
import type { WrittenDraft } from "../state/draftBook.ts";
import type { DraftBox } from "../state/draftsController.ts";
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

/**
 * The message box: one floating pill of `+`, a growing text field that
 * shows and keeps its draft (`box`; the text of an edit is never one), and
 * a round Send, with the `@` picker, the Editing
 * banner, and in a thread the "Also send to #channel" choice above it. What it sends is `toSentText`'s: each picked name as
 * its person's token, nothing else changed. With `attachments`, a `+`
 * opens Photo library, Take photo and Choose file; the files ride above
 * the field while they upload, and a message may be files alone. Send
 * waits until every file is ready.
 */
export function MessageComposer({
  box,
  placeholder,
  candidates,
  inChannel,
  channelName,
  peopleInChannel,
  alsoSendLabel,
  editing,
  attachments,
  onSend,
  onSaveEdit,
  onCancelEdit,
  onSearchSlack,
}: {
  /** What the box holds, which it writes to on every key: the same one for its life. */
  readonly box: DraftBox;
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
  /** `written`: what the person saw in the box, its words before `sentText`'s tokens. */
  readonly onSend: (
    sentText: string,
    alsoInChannel: boolean,
    written: WrittenDraft,
  ) => Promise<ActionResult>;
  readonly onSaveEdit: (messageId: string, sentText: string) => Promise<ActionResult>;
  readonly onCancelEdit: () => void;
  readonly onSearchSlack?: (query: string) => void;
}) {
  const { colors, radii, spacing, typography } = useTheme();
  const draft = useSyncExternalStore(box.subscribe, box.getSnapshot);
  const [edited, setEdited] = useState<Pick<ComposerEdit, "text" | "picked">>({
    text: "",
    picked: [],
  });
  const [caret, setCaret] = useState(0);
  const [forcedCaret, setForcedCaret] = useState<number | undefined>(undefined);
  const [alsoSend, setAlsoSend] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [seen, setSeen] = useState({ ready: draft.ready, revision: draft.revision });
  const sending = useRef(false);

  // Leaving the screen is leaving the box: no blur comes with it.
  useEffect(() => box.leave, [box]);

  // Entering or leaving the Editing state swaps what the field holds.
  const nextEditingId = editing?.messageId ?? null;
  if (nextEditingId !== editingId) {
    setEditingId(nextEditingId);
    setProblem(null);
    if (editing !== null) {
      setEdited({ text: editing.text, picked: editing.picked });
    }
  }

  // Text that came by itself (shared, or written on another device): the caret goes after it.
  if (draft.ready && (!seen.ready || draft.revision !== seen.revision)) {
    setSeen({ ready: true, revision: draft.revision });
    if (seen.ready && editing === null) {
      setCaret(draft.text.length);
      setForcedCaret(draft.text === "" ? undefined : draft.text.length);
    }
  }

  const text = editing === null ? draft.text : edited.text;
  // The names in a draft from before picks were kept become picks as people load.
  const picked =
    editing === null
      ? restoreDraftPicks(draft.restored, text, draft.picked, candidates)
      : edited.picked;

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

  /** The field holds `next`, with `added` just picked. */
  const change = (next: string, added: PickedPerson | null = null) => {
    setProblem(null);
    setForcedCaret(undefined);
    // Read now, not when this was drawn: two keys may come between two frames.
    const now = box.getSnapshot();
    const before =
      editing === null
        ? restoreDraftPicks(now.restored, now.text, now.picked, candidates)
        : edited.picked;
    const written = picksWritten(next, before);
    const people = added === null ? written : [...written, added];
    if (editing === null) {
      box.type(next, people);
    } else {
      setEdited({ text: next, picked: people });
    }
  };

  const pick = (option: MentionOption) => {
    if (active === undefined) {
      return;
    }
    const inserted = insertMention(text, active, option);
    change(inserted.text, inserted.picked);
    setCaret(inserted.caret);
    setForcedCaret(inserted.caret);
  };

  const finish = async (work: () => Promise<ActionResult>) => {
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
    setProblem(result.ok ? null : result.problem);
    if (result.ok && editing === null) {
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
    const sentText = toSentText(text, picked, inChannel);
    const isPlainReply = alsoSendLabel !== undefined && !alsoSend;
    // As they are now: another device may change the box while a question is open.
    const written = { id: draft.id, text: draft.text };
    const go = () => {
      void finish(() =>
        editing === null
          ? onSend(sentText, alsoSend, written)
          : onSaveEdit(editing.messageId, sentText),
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
          // Until the phone's store was read: typing sooner would hide what waits there.
          editable={editing !== null || draft.ready}
          onFocus={box.focus}
          onBlur={box.leave}
          onChangeText={(next) => change(next)}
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

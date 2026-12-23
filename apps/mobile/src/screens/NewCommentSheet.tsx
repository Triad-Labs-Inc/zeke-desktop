import { useRef, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import {
  type CommentDraft,
  type CommentPerson,
  type CommentText,
  commentBodyProblem,
  commentTooLongCopy,
  emptyCommentText,
  mentionedIdsIn,
} from "../lib/docCommentsModel.ts";
import { commentsOfflineCopy, type DocCommentsController } from "../state/docCommentsController.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "../ui/AppText.tsx";
import { Sheet } from "../ui/Sheet.tsx";
import { ImageChip } from "./ImageChip.tsx";
import { useMounted } from "../ui/useMounted.ts";
import { DocCommentField } from "./DocCommentField.tsx";

/**
 * Writing a comment (Paper M5): Cancel and "Comment" in the sheet's
 * header, the text it is about on a quiet box, the comment's box (with
 * `@` for people) and Comment under it. The text stays highlighted in the
 * doc until the comment is sent or cancelled; either ends the draft
 * (`onDone`). Offline (M20), Comment stays off and the sheet says why.
 * A comment on a whole image shows a quiet Image chip and its caption in
 * the box, and the image stays ringed in the doc.
 */
export function NewCommentSheet({
  draft,
  comments,
  people,
  offline,
  onDone,
  label,
  unsent = emptyCommentText,
  onKeep,
  onSent,
}: {
  /** The text or image the comment is about, or `null` while none is being written. */
  readonly draft: CommentDraft | null;
  readonly comments: DocCommentsController;
  readonly people: ReadonlyArray<CommentPerson>;
  readonly offline: boolean;
  readonly onDone: () => void;
  /** On a whiteboard, what the comment is on in words, in place of its quote. */
  readonly label?: string | undefined;
  /** What was written before and never sent, and hears what is written: closing the sheet keeps it, Cancel does not. */
  readonly unsent?: CommentText;
  readonly onKeep?: (value: CommentText) => void;
  /** Hears what was sent, also once its sheet closed. */
  readonly onSent?: (value: CommentText) => void;
}) {
  return (
    <Sheet
      visible={draft !== null}
      title="Comment"
      onClose={onDone}
      leading={{
        label: "Cancel",
        onPress: () => {
          onKeep?.(emptyCommentText);
          onDone();
        },
      }}
      trailing={null}
    >
      {draft === null ? null : (
        // A new box for each draft.
        <NewCommentBody
          key={draft.key}
          draft={draft}
          comments={comments}
          people={people}
          offline={offline}
          onDone={onDone}
          label={label}
          unsent={unsent}
          onKeep={onKeep}
          onSent={onSent}
        />
      )}
    </Sheet>
  );
}

function NewCommentBody({
  draft,
  comments,
  people,
  offline,
  onDone,
  label,
  unsent,
  onKeep,
  onSent,
}: {
  readonly draft: CommentDraft;
  readonly comments: DocCommentsController;
  readonly people: ReadonlyArray<CommentPerson>;
  readonly offline: boolean;
  readonly onDone: () => void;
  readonly label: string | undefined;
  readonly unsent: CommentText;
  readonly onKeep: ((value: CommentText) => void) | undefined;
  readonly onSent: ((value: CommentText) => void) | undefined;
}) {
  const { colors, radii, spacing, typography } = useTheme();
  const [value, setValue] = useState<CommentText>(unsent);
  const [problem, setProblem] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  // `sending` lands on the next render: two taps in one frame send once.
  const sendingNow = useRef(false);
  const mounted = useMounted();
  const bodyProblem = commentBodyProblem(value.text);
  const canSend = bodyProblem === null && !sending && !offline;

  const send = () => {
    if (!canSend || sendingNow.current) return;
    sendingNow.current = true;
    setSending(true);
    setProblem(null);
    void comments
      .createComment({
        body: value.text,
        quote: draft.quote,
        anchor: draft.anchor,
        targetBlockId: draft.targetBlockId,
        mentionedUserIds: mentionedIdsIn(value.text, value.picks),
      })
      .then((failure) => {
        sendingNow.current = false;
        if (failure === null) onSent?.(value);
        // Cancelled while it was out: the answer belongs to no box any more.
        if (!mounted.current) return;
        setSending(false);
        if (failure === null) {
          onDone();
        } else {
          setProblem(failure);
        }
      });
  };

  const note = offline
    ? commentsOfflineCopy
    : bodyProblem === "tooLong"
      ? commentTooLongCopy
      : problem;

  return (
    <View style={{ gap: spacing.md }}>
      {label !== undefined ? (
        <AppText variant="footnote" color="secondary" numberOfLines={2}>
          {label}
        </AppText>
      ) : draft.quote.trim() === "" && draft.targetBlockId === null ? null : (
        <View
          accessible
          accessibilityLabel={
            draft.targetBlockId === null
              ? `Commenting on: ${draft.quote}`
              : draft.quote.trim() === ""
                ? "Commenting on an image"
                : `Commenting on an image: ${draft.quote}`
          }
          style={[
            styles.quote,
            {
              backgroundColor: colors.surface,
              borderColor: colors.border,
              borderRadius: radii.md,
            },
          ]}
        >
          {draft.targetBlockId === null ? null : <ImageChip />}
          {draft.quote.trim() === "" ? null : (
            <AppText
              variant="footnote"
              color="secondary"
              numberOfLines={4}
              style={styles.quoteText}
            >
              {draft.quote}
            </AppText>
          )}
        </View>
      )}
      <DocCommentField
        value={value}
        onChange={(next) => {
          setValue(next);
          onKeep?.(next);
          setProblem(null);
        }}
        people={people}
        label="Comment"
        placeholder="Add a comment, or @ someone"
        autoFocus
        editable={!sending}
        style={[typography.body, styles.body]}
      />
      {note === null ? null : (
        <View accessibilityRole="alert">
          <AppText variant="footnote" color={offline ? "secondary" : "problem"}>
            {note}
          </AppText>
        </View>
      )}
      <View style={styles.actions}>
        <AppText variant="footnote" color="secondary" style={styles.hint}>
          @ to mention
        </AppText>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Comment"
          accessibilityHint="Posts your comment for everyone who can comment on this doc."
          accessibilityState={{ disabled: !canSend, busy: sending }}
          disabled={!canSend}
          onPress={send}
          hitSlop={4}
          style={[
            styles.post,
            {
              backgroundColor: canSend ? colors.primary : colors.surfaceMuted,
              borderRadius: radii.md,
            },
          ]}
        >
          <AppText
            variant="callout"
            numberOfLines={1}
            maxFontSizeMultiplier={1.6}
            style={[
              styles.postText,
              { color: canSend ? colors.primaryForeground : colors.disabled },
            ]}
          >
            {sending ? "Posting…" : "Comment"}
          </AppText>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  // Paper M5: a 1pt box, 10 by 12 in, 14/20 text.
  quote: { borderWidth: 1, paddingVertical: 10, paddingHorizontal: 12, gap: 6 },
  quoteText: { fontSize: 14, lineHeight: 20 },
  // Paper M5: the comment in 17/24.
  body: { fontSize: 17, lineHeight: 24, minHeight: 48 },
  actions: { flexDirection: "row", alignItems: "center", gap: 12 },
  hint: { flex: 1 },
  // Paper M5: 36 tall, 16 in; 44 to the touch with its slop.
  post: { minHeight: 36, paddingHorizontal: 16, justifyContent: "center" },
  postText: { fontWeight: "600" },
});

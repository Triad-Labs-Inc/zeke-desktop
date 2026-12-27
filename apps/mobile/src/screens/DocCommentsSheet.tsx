import { type ReactElement, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  StyleSheet,
  View,
} from "react-native";
import {
  bodySegments,
  type CommentPerson,
  type CommentText,
  commentBodyProblem,
  commentsShown,
  commentTimeLabel,
  commentTooLongCopy,
  emptyCommentText,
  isImageComment,
  isOpenComment,
  mentionedIdsIn,
  mentionedNamesOf,
  repliesLabel,
} from "../lib/docCommentsModel.ts";
import type { CommentPlaceLabel } from "../lib/boardCommentsModel.ts";
import type { DocComment, DocCommentReply } from "../lib/wire.ts";
import {
  commentsOfflineCopy,
  type DocCommentsController,
  type DocCommentsView,
} from "../state/docCommentsController.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { iconStroke } from "../theme/tokens.ts";
import { AppText } from "../ui/AppText.tsx";
import { Avatar } from "../ui/Avatar.tsx";
import { Banner } from "../ui/Banner.tsx";
import { Check, RotateCcw } from "../ui/icons.ts";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { Sheet } from "../ui/Sheet.tsx";
import { useMinuteClock } from "../ui/useMinuteClock.ts";
import { useMounted } from "../ui/useMounted.ts";
import { type CommentFieldProps, useCommentField } from "./DocCommentField.tsx";
import { ImageChip } from "./ImageChip.tsx";

/**
 * The doc's comments (Paper M6): "Comments" and Done, Open and Resolved
 * with their counts, then each comment, oldest first: the text it is
 * about on a quiet box (a tap shows it in the doc), its author, when, and
 * what it says, then Reply and Resolve. The selected comment (tapped in
 * the doc, or Reply) opens with every reply and its reply box; the others
 * show how many replies they have. The keyboard comes up only for Reply:
 * a comment opened to read (tapped in the doc, or from the Inbox) does
 * not raise it. A resolved comment offers Reopen.
 * Offline, nothing can be sent and the sheet says why (M20). A comment
 * on a whole image shows a quiet Image chip by its caption; a tap on it
 * brings the image into view.
 *
 * Only someone who may comment ever sees it: the controller closes it
 * the moment their role drops to view (M10).
 */
export function DocCommentsSheet({
  comments,
  view,
  people,
  places,
}: {
  readonly comments: DocCommentsController;
  readonly view: DocCommentsView;
  readonly people: ReadonlyArray<CommentPerson>;
  /** On a whiteboard, what each comment is on, in the board's own order; a doc's quote says it. */
  readonly places?: ReadonlyMap<string, CommentPlaceLabel>;
}) {
  const { colors, spacing } = useTheme();
  const now = useMinuteClock();
  const shown = commentsShown(view.comments, view.filter, places);
  const list = useRef<ScrollViewInstance>(null);
  // The request last scrolled for: each one (a comment tapped in the doc) scrolls once.
  const scrolledFor = useRef(0);

  // The sheet lays its comments out each time it opens: the selected one is brought into view.
  const scrollToActive = (commentId: string, y: number) => {
    if (commentId !== view.activeCommentId || view.focusRequest === scrolledFor.current) return;
    scrolledFor.current = view.focusRequest;
    list.current?.scrollTo({ y: Math.max(0, y - spacing.sm), animated: true });
  };

  return (
    <Sheet
      visible={view.enabled && view.sheetOpen}
      title="Comments"
      onClose={comments.closeSheet}
      trailing={{ label: "Done", onPress: comments.closeSheet }}
      scrollable={false}
    >
      <View style={[styles.fill, { gap: spacing.md }]}>
        <SegmentedControl
          accessibilityLabel="Show comments"
          options={[
            { value: "open", label: `Open · ${String(view.openCount)}` },
            { value: "resolved", label: `Resolved · ${String(view.resolvedCount)}` },
          ]}
          value={view.filter}
          onChange={comments.setFilter}
        />
        {view.offline ? <Banner tone="offline" message={commentsOfflineCopy} /> : null}
        {view.error === null ? null : <Banner tone="problem" message={view.error} />}
        <ScrollView
          ref={list}
          style={[styles.fill, { marginHorizontal: -spacing.lg }]}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          automaticallyAdjustKeyboardInsets
          contentContainerStyle={{ paddingBottom: spacing.xl }}
        >
          {view.loading ? (
            <ActivityIndicator
              accessibilityLabel="Loading comments"
              color={colors.secondary}
              style={{ paddingVertical: spacing.xl }}
            />
          ) : shown.length === 0 && view.error === null ? (
            <AppText
              variant="callout"
              color="secondary"
              style={{ paddingHorizontal: spacing.lg, paddingVertical: spacing.lg }}
            >
              {view.filter === "open" ? "No open comments." : "No resolved comments."}
            </AppText>
          ) : (
            shown.map((comment) => (
              <View
                key={comment.id}
                onLayout={(event) => scrollToActive(comment.id, event.nativeEvent.layout.y)}
              >
                <CommentThread
                  comment={comment}
                  active={comment.id === view.activeCommentId}
                  offline={view.offline}
                  comments={comments}
                  people={people}
                  now={now}
                  place={places?.get(comment.id)}
                />
              </View>
            ))
          )}
        </ScrollView>
      </View>
    </Sheet>
  );
}

/** A comment's or reply's author, when, and what it says (Paper M6). */
function Message({
  message,
  people,
  now,
}: {
  readonly message: DocComment | DocCommentReply;
  readonly people: ReadonlyArray<CommentPerson>;
  readonly now: number;
}) {
  const { spacing } = useTheme();
  const when = commentTimeLabel(message.createdAt, now);
  const segments = bodySegments(message.body, mentionedNamesOf(message.mentionedUserIds, people));
  return (
    <View
      accessible
      accessibilityLabel={[message.authorName, when, message.body].filter(Boolean).join(", ")}
      style={[styles.message, { gap: spacing.md - 2 }]}
    >
      <Avatar name={message.authorName} tintKey={message.authorId} size={28} shape="circle" />
      <View style={styles.fill}>
        <View style={[styles.byline, { gap: 6 }]}>
          <AppText variant="callout" numberOfLines={1} style={styles.author}>
            {message.authorName}
          </AppText>
          <AppText variant="footnote" color="secondary" numberOfLines={1} style={styles.when}>
            {when}
          </AppText>
        </View>
        <AppText variant="callout" style={styles.text}>
          {segments.map((segment, index) =>
            segment.mention ? (
              <AppText key={index} variant="callout" color="onSurface" style={styles.mention}>
                {segment.text}
              </AppText>
            ) : (
              segment.text
            ),
          )}
        </AppText>
      </View>
    </View>
  );
}

/**
 * One comment. Resting: its quote, its first message, how many replies,
 * then Reply and Resolve. Selected: every reply, then the reply box with
 * Resolve (Send while there is text). A resolved comment says who
 * resolved it and offers Reopen.
 */
function CommentThread({
  comment,
  active,
  offline,
  comments,
  people,
  now,
  place,
}: {
  readonly comment: DocComment;
  readonly active: boolean;
  readonly offline: boolean;
  readonly comments: DocCommentsController;
  readonly people: ReadonlyArray<CommentPerson>;
  readonly now: number;
  readonly place: CommentPlaceLabel | undefined;
}) {
  const { colors, radii, spacing } = useTheme();
  const resolved = !isOpenComment(comment);
  const [value, setValue] = useState<CommentText>(() => comments.unsentReply(comment.id));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Reply was tapped: the reply box takes the keyboard when it opens.
  const [replyTapped, setReplyTapped] = useState(false);
  if (!active && replyTapped) setReplyTapped(false);
  const busyNow = useRef(false);
  const mounted = useMounted();
  const bodyProblem = commentBodyProblem(value.text);
  const typing = value.text.trim() !== "";

  const finish = (failure: string | null, after?: () => void) => {
    busyNow.current = false;
    if (!mounted.current) return;
    setBusy(false);
    setProblem(failure);
    if (failure === null) after?.();
  };
  const start = () => {
    if (busyNow.current || offline) return false;
    busyNow.current = true;
    setBusy(true);
    setProblem(null);
    return true;
  };
  const reply = () => {
    if (bodyProblem !== null || !start()) return;
    const sent = value;
    void comments
      .replyToComment(comment.id, {
        body: sent.text,
        mentionedUserIds: mentionedIdsIn(sent.text, sent.picks),
      })
      .then((failure) => {
        // The sheet may have closed meanwhile: what was sent is not offered again.
        if (failure === null && comments.unsentReply(comment.id) === sent) {
          comments.keepReply(comment.id, emptyCommentText);
        }
        // Text typed while the reply was out stays.
        finish(failure, () =>
          setValue((current) => {
            const left = current === sent ? emptyCommentText : current;
            comments.keepReply(comment.id, left);
            return left;
          }),
        );
      });
  };
  const toggleResolved = () => {
    if (!start()) return;
    void comments.setResolved(comment.id, !resolved).then((failure) => finish(failure));
  };

  const note = bodyProblem === "tooLong" ? commentTooLongCopy : problem;
  const quoteStyle = [
    styles.quote,
    {
      backgroundColor: active ? colors.actionSoft : colors.surface,
      borderColor: colors.border,
      borderRadius: radii.sm,
    },
  ];
  const onImage = isImageComment(comment);
  const quoteText = (
    <>
      {onImage ? <ImageChip /> : null}
      {comment.quote === "" ? null : (
        <AppText variant="footnote" color="secondary" numberOfLines={active ? 6 : 2}>
          {comment.quote}
        </AppText>
      )}
    </>
  );
  const quoteLabel = onImage
    ? comment.quote === ""
      ? "On an image"
      : `On an image: ${comment.quote}`
    : `On: ${comment.quote}`;
  const action =
    active && typing ? (
      <PillButton
        label={busy ? "Sending…" : "Send"}
        accessibilityLabel="Send reply"
        disabled={busy || offline || bodyProblem !== null}
        onPress={reply}
        primary
      />
    ) : (
      <PillButton
        label={resolved ? "Reopen" : "Resolve"}
        accessibilityLabel={resolved ? "Reopen comment" : "Resolve comment"}
        icon={resolved ? "reopen" : "resolve"}
        disabled={busy || offline}
        onPress={toggleResolved}
      />
    );

  return (
    <View
      style={[
        styles.thread,
        {
          borderBottomColor: colors.border,
          paddingHorizontal: spacing.lg,
          paddingVertical: 14,
          gap: 10,
          backgroundColor: active ? colors.surface : "transparent",
        },
      ]}
    >
      {place !== undefined ? (
        <PlaceLine
          place={place}
          onPress={resolved || !place.canShow ? null : () => comments.showInDoc(comment.id)}
        />
      ) : comment.quote === "" && !onImage ? null : resolved ? (
        // A resolved comment has no mark in the doc to show: its quote is only text.
        <View accessible accessibilityLabel={quoteLabel} style={quoteStyle}>
          {quoteText}
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={quoteLabel}
          accessibilityHint={
            onImage ? "Shows this image in the doc." : "Shows this text in the doc."
          }
          onPress={() => comments.showInDoc(comment.id)}
          style={quoteStyle}
        >
          {quoteText}
        </Pressable>
      )}
      <Message message={comment} people={people} now={now} />
      {active ? (
        comment.replies.map((each) => (
          <Message key={each.id} message={each} people={people} now={now} />
        ))
      ) : comment.replies.length > 0 ? (
        <AppText variant="footnote" color="secondary" style={styles.indent}>
          {repliesLabel(comment.replies.length)}
        </AppText>
      ) : null}
      {resolved && comment.resolvedByName !== null ? (
        <AppText variant="footnote" color="secondary" style={styles.indent}>
          Resolved by {comment.resolvedByName}
        </AppText>
      ) : null}
      {active ? (
        <ReplyRow
          value={value}
          onChange={(next) => {
            setValue(next);
            comments.keepReply(comment.id, next);
            setProblem(null);
          }}
          people={people}
          label={`Reply to ${comment.authorName}`}
          placeholder="Reply"
          editable={!busy}
          autoFocus={replyTapped && !resolved}
          style={styles.replyText}
          action={action}
        />
      ) : (
        <View style={[styles.actions, styles.indent, { gap: 10 }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Reply to ${comment.authorName}`}
            onPress={() => {
              setReplyTapped(true);
              comments.selectFromList(comment.id);
            }}
            hitSlop={8}
            style={styles.replyWord}
          >
            <AppText variant="footnote" color="secondary" style={styles.strong}>
              Reply
            </AppText>
          </Pressable>
          {action}
        </View>
      )}
      {note === null ? null : (
        <View accessibilityRole="alert" style={styles.indent}>
          <AppText variant="footnote" color="problem">
            {note}
          </AppText>
        </View>
      )}
    </View>
  );
}

/** What a comment on a whiteboard is on, with its pin's number; a tap shows it on the board. */
function PlaceLine({
  place: { label, number },
  onPress,
}: {
  readonly place: CommentPlaceLabel;
  readonly onPress: (() => void) | null;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessible
      accessibilityLabel={number === null ? label : `Comment ${String(number)}, ${label}`}
      {...(onPress === null
        ? { disabled: true }
        : {
            accessibilityRole: "button" as const,
            accessibilityHint: "Shows it on the whiteboard.",
            onPress,
          })}
      hitSlop={8}
      style={styles.place}
    >
      {number === null ? null : (
        <View style={[styles.pin, { backgroundColor: colors.secondary }]}>
          <AppText
            variant="label"
            color="onAction"
            maxFontSizeMultiplier={1.2}
            style={styles.pinNumber}
          >
            {String(number)}
          </AppText>
        </View>
      )}
      <AppText variant="footnote" color="secondary" numberOfLines={2} style={styles.shrink}>
        {label}
      </AppText>
    </Pressable>
  );
}

/** The selected comment's reply box and its button; the `@` picker sits under the row, never inside the rounded box. */
function ReplyRow({ action, ...field }: CommentFieldProps & { readonly action: ReactElement }) {
  const { colors } = useTheme();
  const { input, mentions } = useCommentField(field);
  return (
    <>
      <View style={[styles.actions, styles.indent, { gap: 10 }]}>
        <View
          style={[styles.replyBox, { borderColor: colors.border, backgroundColor: colors.surface }]}
        >
          {input}
        </View>
        {action}
      </View>
      {mentions === null ? null : <View style={styles.indent}>{mentions}</View>}
    </>
  );
}

/** Paper M6's 30-point pill (Resolve), 44 to the touch. */
function PillButton({
  label,
  accessibilityLabel,
  icon,
  disabled,
  onPress,
  primary = false,
}: {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly icon?: "resolve" | "reopen";
  readonly disabled: boolean;
  readonly onPress: () => void;
  readonly primary?: boolean;
}) {
  const { colors } = useTheme();
  const ink = disabled ? colors.disabled : primary ? colors.onAction : colors.onSurface;
  const Icon = icon === "reopen" ? RotateCcw : Check;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={7}
      style={[
        styles.pill,
        primary && !disabled
          ? { backgroundColor: colors.action, borderColor: colors.action }
          : { borderColor: colors.border },
      ]}
    >
      {icon === undefined ? null : <Icon size={14} color={ink} strokeWidth={iconStroke.strong} />}
      <AppText
        variant="footnote"
        numberOfLines={1}
        maxFontSizeMultiplier={1.4}
        style={[styles.strong, { color: ink }]}
      >
        {label}
      </AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  thread: { borderBottomWidth: StyleSheet.hairlineWidth },
  // Paper M6: a 1pt box, 6 by 10 in, 13/18 text.
  quote: { borderWidth: 1, paddingVertical: 6, paddingHorizontal: 10, gap: 4 },
  place: { flexDirection: "row", alignItems: "center", gap: 8 },
  shrink: { flexShrink: 1 },
  pin: {
    minWidth: 20,
    height: 20,
    borderRadius: 10,
    borderBottomLeftRadius: 3,
    paddingHorizontal: 4,
    alignItems: "center",
    justifyContent: "center",
  },
  pinNumber: { fontWeight: "600" },
  message: { flexDirection: "row" },
  byline: { flexDirection: "row", alignItems: "baseline" },
  author: { flexShrink: 1, fontWeight: "600" },
  when: { flexShrink: 0 },
  // Paper M6: 15/21.
  text: { fontWeight: "400", lineHeight: 21 },
  mention: { fontWeight: "600" },
  // Past the 28-point avatar and its 10-point gap.
  indent: { paddingLeft: 38 },
  actions: { flexDirection: "row", alignItems: "center" },
  replyWord: { flex: 1, minHeight: 30, justifyContent: "center" },
  replyBox: {
    flex: 1,
    minHeight: 34,
    justifyContent: "center",
    borderWidth: 1,
    borderRadius: 17,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  replyText: { fontSize: 15, lineHeight: 20 },
  pill: {
    minWidth: 92,
    minHeight: 30,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    alignSelf: "flex-start",
    gap: 5,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderRadius: 999,
  },
  strong: { fontWeight: "600" },
});

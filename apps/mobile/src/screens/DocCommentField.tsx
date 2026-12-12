import { type ReactElement, useState } from "react";
import {
  Pressable,
  type StyleProp,
  StyleSheet,
  TextInput,
  type TextStyle,
  View,
} from "react-native";
import {
  type CommentPerson,
  type CommentText,
  type MentionPick,
  mentionCandidates,
  mentionQueryAt,
  pickMention,
} from "../lib/docCommentsModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "../ui/AppText.tsx";
import { Avatar } from "../ui/Avatar.tsx";

export interface CommentFieldProps {
  readonly value: CommentText;
  readonly onChange: (next: CommentText) => void;
  readonly people: ReadonlyArray<CommentPerson>;
  readonly label: string;
  readonly placeholder: string;
  readonly editable?: boolean;
  readonly autoFocus?: boolean;
  readonly style?: StyleProp<TextStyle>;
}

/**
 * A comment's or reply's text box that grows with its text, with the `@`
 * picker of the workspace's people under it, as the desktop's
 * `doc-comment-field.tsx` (people only; doc comments name no channel).
 * Picking puts `@Name ` in the text and keeps the person among the picks,
 * so the comment mentions them (`mentionedIdsIn`). Return adds a line.
 */
export function DocCommentField(props: CommentFieldProps) {
  const { input, mentions } = useCommentField(props);
  return (
    <View style={styles.field}>
      {input}
      {mentions}
    </View>
  );
}

/**
 * The comment field's text box and its `@` picker (`null` while it offers
 * nobody), for a screen that places them apart: the reply pill keeps the
 * picker outside its rounded box. While the box cannot be edited (its
 * text is being sent), the picker neither shows nor picks, so the text
 * cannot change mid-send.
 */
export function useCommentField({
  value,
  onChange,
  people,
  label,
  placeholder,
  editable = true,
  autoFocus = false,
  style,
}: CommentFieldProps): { readonly input: ReactElement; readonly mentions: ReactElement | null } {
  const { colors } = useTheme();
  const [caret, setCaret] = useState(0);
  const [forcedCaret, setForcedCaret] = useState<number | undefined>(undefined);
  const mention = mentionQueryAt(value.text, caret);
  const rows = mention === null || !editable ? [] : mentionCandidates(people, mention.query);

  const pick = (person: MentionPick) => {
    if (mention === null || !editable) return;
    const next = pickMention(value, mention, caret, person);
    onChange(next.value);
    setCaret(next.caret);
    setForcedCaret(next.caret);
  };

  const input = (
    <TextInput
      accessibilityLabel={label}
      accessibilityHint="Type @ to mention someone."
      value={value.text}
      onChangeText={(text) => onChange({ text, picks: value.picks })}
      onSelectionChange={(event) => {
        setCaret(event.nativeEvent.selection.end);
        setForcedCaret(undefined);
      }}
      {...(forcedCaret === undefined
        ? {}
        : { selection: { start: forcedCaret, end: forcedCaret } })}
      placeholder={placeholder}
      placeholderTextColor={colors.secondary}
      editable={editable}
      autoFocus={autoFocus}
      multiline
      scrollEnabled={false}
      style={[styles.input, { color: colors.onSurface }, style]}
    />
  );
  const mentions = rows.length === 0 ? null : <MentionRows rows={rows} onPick={pick} />;
  return { input, mentions };
}

/** The people `@` offers, each a 44-point row with their initial. */
function MentionRows({
  rows,
  onPick,
}: {
  readonly rows: ReadonlyArray<MentionPick>;
  readonly onPick: (person: MentionPick) => void;
}) {
  const { colors, radii, spacing } = useTheme();
  return (
    <View
      accessibilityRole="menu"
      accessibilityLabel="People"
      style={[
        styles.rows,
        {
          backgroundColor: colors.surface,
          borderColor: colors.border,
          borderRadius: radii.lg,
          marginTop: spacing.xs,
        },
      ]}
    >
      {rows.map((person) => (
        <Pressable
          key={person.userId}
          accessibilityRole="menuitem"
          accessibilityLabel={`Mention ${person.name}`}
          onPress={() => onPick(person)}
          style={({ pressed }) => [
            styles.row,
            {
              paddingHorizontal: spacing.md,
              gap: spacing.md,
              backgroundColor: pressed ? colors.hover : "transparent",
            },
          ]}
        >
          <Avatar name={person.name} tintKey={person.userId} size={24} shape="circle" />
          <AppText variant="callout" numberOfLines={1} style={styles.fill}>
            {person.name}
          </AppText>
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  field: { flexGrow: 1, flexShrink: 1, minWidth: 0 },
  fill: { flex: 1, minWidth: 0 },
  input: { padding: 0, margin: 0, textAlignVertical: "top" },
  rows: { borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  row: { minHeight: 44, flexDirection: "row", alignItems: "center" },
});

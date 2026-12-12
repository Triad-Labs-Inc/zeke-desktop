import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { blockChoices, type FormatCommand, type ToolbarState } from "../lib/docEditorBridge.ts";
import {
  blockChoiceLabels,
  buttonAction,
  isButtonActive,
  isButtonEnabled,
  type KeyboardBarButton,
  keyboardBarButtons,
  trayButtons,
} from "../lib/docFormattingModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "../ui/AppText.tsx";
import {
  Bold,
  Check,
  Code,
  Heading,
  type Icon,
  Italic,
  Link,
  List,
  ListChecks,
  MessageSquare,
  Strikethrough,
  TextQuote,
} from "../ui/icons.ts";

const buttonIcons: Readonly<Record<Exclude<KeyboardBarButton["id"], "divider">, Icon>> = {
  blocks: Heading,
  bold: Bold,
  italic: Italic,
  strike: Strikethrough,
  code: Code,
  link: Link,
  bulletList: List,
  taskList: ListChecks,
  blockquote: TextQuote,
  codeBlock: Code,
};

/** Paper M3, M4: icons drawn at 2 points, Bold a little heavier. */
const iconStrokeWidth = 2;

/**
 * The bar above the keyboard while an editor writes in a doc's body
 * (Paper M3, M4): the tray's toggle, bold, italic and the common blocks on
 * the left, in one row that fits a 390-point iPhone, and Comment at the
 * end, filled while the selection can take a comment and quiet otherwise.
 * Where the row does not fit (a narrower window, larger iOS text) the
 * formatting buttons scroll sideways and Comment stays whole at the end.
 * The tray opens over the bar, above the keyboard, with the rest of the
 * desktop's controls: strikethrough, inline code and link, then every
 * block kind.
 *
 * Its buttons are React Native views: pressing one never takes the
 * keyboard's focus from the doc's WebView, so the keyboard stays up.
 */
export function DocKeyboardBar({
  toolbar,
  onCommand,
  onEditLink,
  onComment,
}: {
  readonly toolbar: ToolbarState;
  readonly onCommand: (command: FormatCommand) => void;
  readonly onEditLink: () => void;
  readonly onComment: () => void;
}) {
  const { colors, radii } = useTheme();
  const [blocksOpen, setBlocksOpen] = useState(false);

  const press = (button: KeyboardBarButton) => {
    const action = buttonAction(button, toolbar);
    switch (action.kind) {
      case "command":
        setBlocksOpen(false);
        onCommand(action.command);
        return;
      case "toggleBlocks":
        setBlocksOpen((open) => !open);
        return;
      case "editLink":
        setBlocksOpen(false);
        onEditLink();
        return;
      case "none":
        return;
    }
  };

  /** A button of the bar or the tray's top row; the tray's shows its name beside its icon. */
  const renderButton = (button: KeyboardBarButton, named: boolean) => {
    if (button.id === "divider") {
      return <View key="divider" style={[styles.divider, { backgroundColor: colors.border }]} />;
    }
    const ButtonIcon = buttonIcons[button.id];
    const active = isButtonActive(button, toolbar, blocksOpen);
    const enabled = isButtonEnabled(button, toolbar);
    return (
      <Pressable
        key={button.id}
        accessibilityRole="button"
        accessibilityLabel={button.label}
        accessibilityState={{ selected: active, disabled: !enabled }}
        disabled={!enabled}
        hitSlop={{ top: 6, bottom: 6 }}
        onPress={() => press(button)}
        style={({ pressed }) => [
          named ? styles.namedButton : styles.button,
          {
            borderRadius: radii.sm,
            backgroundColor: active || pressed ? colors.selected : "transparent",
          },
        ]}
      >
        <ButtonIcon
          size={button.id === "bold" || button.id === "italic" ? 18 : 19}
          color={enabled ? colors.onSurface : colors.disabled}
          strokeWidth={button.id === "bold" ? 2.4 : iconStrokeWidth}
        />
        {named ? (
          <AppText
            variant="footnote"
            numberOfLines={1}
            color={enabled ? "onSurface" : "disabled"}
            style={styles.namedLabel}
          >
            {button.label}
          </AppText>
        ) : null}
      </Pressable>
    );
  };

  return (
    <View>
      {blocksOpen ? (
        <View
          style={[
            styles.tray,
            { backgroundColor: colors.surfacePaper, borderTopColor: colors.border },
          ]}
        >
          <View
            accessibilityRole="toolbar"
            accessibilityLabel="More formatting"
            style={[styles.trayMarks, { borderBottomColor: colors.border }]}
          >
            {trayButtons.map((button) => renderButton(button, true))}
          </View>
          <View accessibilityRole="menu" accessibilityLabel="Turn into" style={styles.trayBlocks}>
            {blockChoices.map((choice) => {
              const active = choice === toolbar.block;
              return (
                <Pressable
                  key={choice}
                  accessibilityRole="menuitem"
                  accessibilityLabel={blockChoiceLabels[choice]}
                  accessibilityState={{ selected: active }}
                  onPress={() => {
                    setBlocksOpen(false);
                    // Chosen from the menu, a kind is set, never toggled back to text.
                    onCommand({ kind: "block", block: choice });
                  }}
                  style={({ pressed }) => [
                    styles.trayItem,
                    {
                      borderRadius: radii.sm,
                      backgroundColor: pressed || active ? colors.selected : "transparent",
                    },
                  ]}
                >
                  <AppText variant="body" numberOfLines={1} style={styles.trayLabel}>
                    {blockChoiceLabels[choice]}
                  </AppText>
                  {active ? (
                    <Check size={16} color={colors.onSurface} strokeWidth={iconStrokeWidth} />
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}
      <View
        accessibilityRole="toolbar"
        accessibilityLabel="Formatting"
        style={[
          styles.bar,
          { backgroundColor: colors.surfacePaper, borderTopColor: colors.border },
        ]}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          bounces={false}
          keyboardShouldPersistTaps="always"
          style={styles.toolsScroll}
          contentContainerStyle={styles.toolsContent}
        >
          {keyboardBarButtons.map((button) => renderButton(button, false))}
        </ScrollView>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Comment"
          accessibilityState={{ disabled: !toolbar.canComment }}
          disabled={!toolbar.canComment}
          onPress={onComment}
          style={[
            styles.comment,
            {
              borderRadius: radii.md,
              backgroundColor: toolbar.canComment ? colors.primary : "transparent",
              borderColor: toolbar.canComment ? colors.primary : colors.border,
            },
          ]}
        >
          <View style={styles.commentInner}>
            <MessageSquare
              size={16}
              color={toolbar.canComment ? colors.primaryForeground : colors.disabled}
              strokeWidth={iconStrokeWidth}
            />
            <AppText
              variant="footnote"
              numberOfLines={1}
              maxFontSizeMultiplier={commentMaxFontSizeMultiplier}
              style={[
                styles.commentText,
                {
                  color: toolbar.canComment ? colors.primaryForeground : colors.disabled,
                  fontWeight: toolbar.canComment ? "600" : "500",
                },
              ]}
            >
              Comment
            </AppText>
          </View>
        </Pressable>
      </View>
    </View>
  );
}

// At 1.15× the 14-point label is about 76 points wide, so Comment is about
// 120 points and the row about 385: a 390-point iPhone still shows every
// button, and its 21-point line stays inside the 34-point button.
const commentMaxFontSizeMultiplier = 1.15;

// Paper M3, M4: a 48-point bar on the paper surface under a 1-point line,
// as the screen's header, 36-point buttons 6 points in, a flush 1×22 line
// between the marks and the blocks, and a 34-point Comment button.
const styles = StyleSheet.create({
  bar: {
    height: 48,
    flexDirection: "row",
    alignItems: "center",
    borderTopWidth: 1,
    paddingHorizontal: 6,
  },
  button: { width: 36, height: 36, alignItems: "center", justifyContent: "center" },
  divider: { width: 1, height: 22 },
  toolsScroll: { flex: 1, minWidth: 0, alignSelf: "stretch" },
  toolsContent: { alignItems: "center" },
  comment: { height: 34, borderWidth: 1, justifyContent: "center", paddingHorizontal: 10 },
  commentInner: { flexDirection: "row", alignItems: "center", gap: 6 },
  commentText: { fontSize: 14, lineHeight: 18 },
  tray: { borderTopWidth: 1 },
  trayMarks: {
    flexDirection: "row",
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  namedButton: {
    flex: 1,
    minHeight: 36,
    paddingHorizontal: 4,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  namedLabel: { flexShrink: 1, fontSize: 14, lineHeight: 18 },
  trayBlocks: {
    flexDirection: "row",
    flexWrap: "wrap",
    paddingHorizontal: 6,
    paddingVertical: 6,
  },
  trayItem: {
    width: "50%",
    minHeight: 44,
    gap: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
  },
  trayLabel: { flexShrink: 1, fontSize: 16, lineHeight: 22 },
});

import { useEffect, useRef, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { useWorkspaceId } from "../state/AppSessionProvider.tsx";
import {
  dismissActionMenu,
  type MenuItem,
  registerActionMenuHost,
  type TextPromptOptions,
} from "./actionMenu.ts";
import { AppText } from "./AppText.tsx";

type ActiveDialog =
  | { readonly kind: "menu"; readonly title: string; readonly items: ReadonlyArray<MenuItem> }
  | { readonly kind: "prompt"; readonly options: TextPromptOptions };

/**
 * Themed modal action sheet and text prompt host for Android, where
 * `ActionSheetIOS` and `Alert.prompt` do not exist. Mounted once inside
 * `ThemeProvider` in `app/_layout.tsx`; renders nothing on iOS. On both it
 * closes a menu left open when the person's workspace changes or goes, so
 * none of its names stay on the screen.
 */
export function ActionMenuHost() {
  const { colors, radii, spacing } = useTheme();
  const insets = useSafeAreaInsets();
  const [active, setActive] = useState<ActiveDialog | null>(null);
  const [draft, setDraft] = useState("");
  // Guards against duplicate presses or `onSubmitEditing` + button tap firing
  // twice before React unmounts the modal.
  const settledRef = useRef<ActiveDialog | null>(null);
  const workspaceId = useWorkspaceId();
  const lastWorkspaceId = useRef(workspaceId);

  useEffect(() => {
    if (lastWorkspaceId.current !== workspaceId) {
      lastWorkspaceId.current = workspaceId;
      dismissActionMenu();
    }
  }, [workspaceId]);

  useEffect(() => {
    if (Platform.OS === "ios") {
      return undefined;
    }
    return registerActionMenuHost({
      showMenu: (title, items) => {
        setActive({ kind: "menu", title, items });
      },
      showPrompt: (options) => {
        setDraft(options.value ?? "");
        setActive({ kind: "prompt", options });
      },
      dismiss: () => setActive(null),
    });
  }, []);

  if (Platform.OS === "ios" || active === null) {
    return null;
  }

  const settle = (then?: () => void) => {
    if (settledRef.current === active) {
      return;
    }
    settledRef.current = active;
    setActive(null);
    then?.();
  };

  if (active.kind === "menu") {
    const close = () => settle();
    return (
      <Modal visible transparent animationType="fade" onRequestClose={close}>
        <View style={[styles.sheetRoot, { backgroundColor: colors.scrim }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close menu"
            onPress={close}
            style={styles.fill}
          />
          <View
            accessibilityViewIsModal
            style={[
              styles.sheetCard,
              {
                backgroundColor: colors.popover,
                borderColor: colors.popoverBorder,
                paddingBottom: Math.max(insets.bottom, spacing.md),
              },
            ]}
          >
            {active.title.trim() === "" ? null : (
              <View
                style={[
                  styles.sheetHeader,
                  { borderBottomColor: colors.popoverBorder, paddingHorizontal: spacing.lg },
                ]}
              >
                <AppText
                  variant="footnote"
                  color="popoverSecondary"
                  accessibilityRole="header"
                  numberOfLines={2}
                  align="center"
                >
                  {active.title}
                </AppText>
              </View>
            )}
            {active.items.map((item, index) => (
              <Pressable
                key={`${item.label}:${String(index)}`}
                accessibilityRole="button"
                accessibilityLabel={item.label}
                onPress={() => settle(item.onPress)}
                style={({ pressed }) => [
                  styles.sheetRow,
                  index > 0 && { borderTopWidth: StyleSheet.hairlineWidth },
                  { borderTopColor: colors.popoverBorder, paddingHorizontal: spacing.lg },
                  pressed && { backgroundColor: colors.popoverSelected },
                ]}
              >
                <AppText
                  variant="body"
                  color={item.destructive === true ? "removed" : "onSurface"}
                  numberOfLines={1}
                >
                  {item.label}
                </AppText>
              </Pressable>
            ))}
            <View style={[styles.sheetDivider, { backgroundColor: colors.popoverBorder }]} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Cancel"
              onPress={close}
              style={({ pressed }) => [
                styles.sheetRow,
                { paddingHorizontal: spacing.lg },
                pressed && { backgroundColor: colors.popoverSelected },
              ]}
            >
              <AppText variant="body" color="popoverSecondary" style={styles.strong}>
                Cancel
              </AppText>
            </Pressable>
          </View>
        </View>
      </Modal>
    );
  }

  const { options } = active;
  const isUrl = options.keyboardType === "url";
  const cancel = () => settle(options.onCancel);
  const submit = () => {
    const value = draft;
    settle(() => options.onSubmit(value));
  };
  const runDestructive = () => {
    const action = options.destructive;
    settle(action?.onPress);
  };

  return (
    <Modal visible transparent animationType="fade" onRequestClose={cancel}>
      <KeyboardAvoidingView behavior="padding" style={styles.fill}>
        <View style={[styles.promptRoot, { backgroundColor: colors.scrim }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close dialog"
            onPress={cancel}
            style={StyleSheet.absoluteFill}
          />
          <View
            accessibilityViewIsModal
            style={[
              styles.promptCard,
              {
                backgroundColor: colors.popover,
                borderColor: colors.popoverBorder,
              },
            ]}
          >
            <View style={{ gap: spacing.xs }}>
              <AppText variant="headline" accessibilityRole="header">
                {options.title}
              </AppText>
              {options.message === undefined ? null : (
                <AppText variant="footnote" color="popoverSecondary">
                  {options.message}
                </AppText>
              )}
            </View>
            <TextInput
              accessibilityLabel={options.title}
              value={draft}
              onChangeText={setDraft}
              autoFocus
              keyboardType={options.keyboardType ?? "default"}
              autoCapitalize={isUrl ? "none" : "sentences"}
              autoCorrect={!isUrl}
              returnKeyType="done"
              onSubmitEditing={submit}
              placeholderTextColor={colors.secondary}
              style={[
                styles.input,
                {
                  color: colors.onSurface,
                  backgroundColor: colors.surfacePaper,
                  borderColor: colors.borderStrong,
                  borderRadius: radii.md,
                },
              ]}
            />
            <View style={styles.promptActions}>
              {options.destructive === undefined ? (
                <View style={styles.fill} />
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={options.destructive.label}
                  onPress={runDestructive}
                  style={({ pressed }) => [
                    styles.promptButton,
                    { borderRadius: radii.sm },
                    pressed && { backgroundColor: colors.popoverSelected },
                  ]}
                >
                  <AppText variant="callout" color="removed">
                    {options.destructive.label}
                  </AppText>
                </Pressable>
              )}
              <View style={styles.promptEnd}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Cancel"
                  onPress={cancel}
                  style={({ pressed }) => [
                    styles.promptButton,
                    { borderRadius: radii.sm },
                    pressed && { backgroundColor: colors.popoverSelected },
                  ]}
                >
                  <AppText variant="callout" color="popoverSecondary">
                    Cancel
                  </AppText>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={options.submitLabel}
                  onPress={submit}
                  style={({ pressed }) => [
                    styles.promptButton,
                    { borderRadius: radii.sm },
                    pressed && { backgroundColor: colors.popoverSelected },
                  ]}
                >
                  <AppText variant="callout" color="onSurface" style={styles.strong}>
                    {options.submitLabel}
                  </AppText>
                </Pressable>
              </View>
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  sheetRoot: { flex: 1, justifyContent: "flex-end" },
  sheetCard: {
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    elevation: 16,
  },
  sheetHeader: {
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
  },
  sheetRow: {
    minHeight: 52,
    justifyContent: "center",
    alignItems: "center",
  },
  sheetDivider: { height: 8 },
  promptRoot: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 24,
  },
  promptCard: {
    width: "100%",
    maxWidth: 342,
    borderRadius: 16,
    padding: 20,
    gap: 16,
    borderWidth: StyleSheet.hairlineWidth,
    elevation: 16,
  },
  input: {
    minHeight: 44,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
  },
  promptActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  promptEnd: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  promptButton: {
    minHeight: 48,
    minWidth: 48,
    paddingHorizontal: 12,
    justifyContent: "center",
    alignItems: "center",
  },
  strong: { fontWeight: "600" },
});

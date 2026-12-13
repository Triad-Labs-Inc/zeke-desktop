import { type ReactNode, useEffect, useRef } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";

/** A word in a sheet's header that does something: Cancel, Add, Done. */
export interface SheetAction {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
}

/**
 * A page sheet with a title and Done, over the screen that opened it, that
 * moves up with the keyboard. A sheet whose content is its own list
 * (`scrollable={false}`) lays it out in the remaining height instead of
 * nesting it in a scroll view. A sheet with its own header words
 * (`leading`, `trailing`) centres its title between them, as iOS does.
 */
export function Sheet({
  visible,
  title,
  onClose,
  onShow,
  onDismiss,
  scrollable = true,
  leading,
  trailing,
  children,
}: {
  readonly visible: boolean;
  readonly title: string;
  readonly onClose: () => void;
  /** Called each time the sheet has opened. */
  readonly onShow?: () => void;
  /** Called each time the sheet has finished closing: another sheet may open then. */
  readonly onDismiss?: () => void;
  readonly scrollable?: boolean;
  /** A word on the left, such as Cancel. */
  readonly leading?: SheetAction;
  /**
   * The word on the right in place of Done, set in bold, such as Add;
   * `null` for none, where the sheet's own button below does it.
   */
  readonly trailing?: SheetAction | null;
  readonly children: ReactNode;
}) {
  const { colors, spacing } = useTheme();
  const custom = leading !== undefined || trailing !== undefined;
  const wasVisible = useRef(visible);
  const onDismissRef = useRef(onDismiss);
  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);
  // React Native's `Modal.onDismiss` only fires on iOS; trigger it on Android
  // when `visible` transitions from true to false so chained sheets still open.
  useEffect(() => {
    if (Platform.OS !== "ios" && wasVisible.current && !visible) {
      onDismissRef.current?.();
    }
    wasVisible.current = visible;
  }, [visible]);
  const content = {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xl,
    gap: spacing.lg,
  };
  return (
    <Modal
      visible={visible}
      animationType="slide"
      {...(Platform.OS === "ios" ? { presentationStyle: "pageSheet" as const } : {})}
      onRequestClose={onClose}
      {...(onShow === undefined ? {} : { onShow })}
      {...(Platform.OS === "ios" && onDismiss !== undefined ? { onDismiss } : {})}
    >
      <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
        {custom ? (
          <View style={[styles.header, styles.customHeader, { paddingHorizontal: spacing.lg }]}>
            <View style={styles.side}>
              {leading === undefined ? null : <HeaderAction action={leading} strong={false} />}
            </View>
            <AppText
              variant="headline"
              accessibilityRole="header"
              numberOfLines={1}
              align="center"
              style={styles.title}
            >
              {title}
            </AppText>
            <View style={[styles.side, styles.end]}>
              {trailing === null ? null : (
                <HeaderAction action={trailing ?? { label: "Done", onPress: onClose }} strong />
              )}
            </View>
          </View>
        ) : (
          <View style={[styles.header, { padding: spacing.lg }]}>
            <AppText variant="headline" style={styles.title}>
              {title}
            </AppText>
            <Pressable accessibilityRole="button" onPress={onClose} hitSlop={12}>
              <AppText variant="callout" color="secondary">
                Done
              </AppText>
            </Pressable>
          </View>
        )}
        <KeyboardAvoidingView style={styles.fill} behavior="padding">
          {scrollable ? (
            <ScrollView
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
              automaticallyAdjustKeyboardInsets
              contentContainerStyle={content}
            >
              {children}
            </ScrollView>
          ) : (
            <View style={[styles.fill, content, { paddingBottom: 0 }]}>{children}</View>
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}

/** A header word, 44 points tall to the touch; greyed and still while it cannot be used. */
function HeaderAction({
  action,
  strong,
}: {
  readonly action: SheetAction;
  readonly strong: boolean;
}) {
  const disabled = action.disabled === true;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={action.label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={action.onPress}
      hitSlop={8}
      style={styles.action}
    >
      <AppText
        variant="body"
        color={disabled ? "disabled" : "onSurface"}
        numberOfLines={1}
        maxFontSizeMultiplier={1.4}
        style={strong ? styles.strong : null}
      >
        {action.label}
      </AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center" },
  customHeader: { minHeight: 52, paddingTop: 4 },
  title: { flex: 1 },
  // Equal sides keep the title centred whatever each word is.
  side: { width: 76, flexDirection: "row" },
  end: { justifyContent: "flex-end" },
  action: { minHeight: 44, justifyContent: "center" },
  strong: { fontWeight: "600" },
});

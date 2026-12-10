import type { ReactNode } from "react";
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";

/**
 * A page sheet with a title and Done, over the screen that opened it, that
 * moves up with the keyboard. A sheet whose content is its own list
 * (`scrollable={false}`) lays it out in the remaining height instead of
 * nesting it in a scroll view.
 */
export function Sheet({
  visible,
  title,
  onClose,
  onShow,
  scrollable = true,
  children,
}: {
  readonly visible: boolean;
  readonly title: string;
  readonly onClose: () => void;
  /** Called each time the sheet has opened. */
  readonly onShow?: () => void;
  readonly scrollable?: boolean;
  readonly children: ReactNode;
}) {
  const { colors, spacing } = useTheme();
  const content = {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xl,
    gap: spacing.lg,
  };
  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
      {...(onShow === undefined ? {} : { onShow })}
    >
      <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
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
        <KeyboardAvoidingView style={styles.fill} behavior="padding">
          {scrollable ? (
            <ScrollView
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="interactive"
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

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center" },
  title: { flex: 1 },
});

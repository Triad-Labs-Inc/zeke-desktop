import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  Animated,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "./AppText.tsx";

/** How far the sheet rises from as it opens. */
const riseFrom = 28;

/**
 * A sheet as tall as what it holds, rising from the bottom over a scrim:
 * a message's actions, a place's options, a short choice. It stops at most
 * of the screen and scrolls past that, so it never covers the screen the
 * way a page sheet (`Sheet.tsx`) does. A tap on the scrim, Android's Back
 * and VoiceOver's escape close it.
 */
export function CompactSheet({
  visible,
  title,
  subtitle,
  onClose,
  onShow,
  onDismiss,
  children,
}: {
  readonly visible: boolean;
  readonly title?: string;
  /** A quiet line under the title. */
  readonly subtitle?: string;
  readonly onClose: () => void;
  /** Called each time the sheet has opened. */
  readonly onShow?: () => void;
  /** Called each time the sheet has finished closing: another sheet may open then. */
  readonly onDismiss?: () => void;
  readonly children: ReactNode;
}) {
  const { colors, spacing } = useTheme();
  const insets = useSafeAreaInsets();
  const [rise] = useState(() => new Animated.Value(riseFrom));
  const wasVisible = useRef(visible);
  const onDismissRef = useRef(onDismiss);
  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);
  // React Native's `Modal.onDismiss` only fires on iOS; trigger it on Android
  // when `visible` turns false so chained sheets still open.
  useEffect(() => {
    if (Platform.OS !== "ios" && wasVisible.current && !visible) {
      onDismissRef.current?.();
    }
    wasVisible.current = visible;
  }, [visible]);
  useEffect(() => {
    const opening = Animated.spring(rise, {
      toValue: 0,
      useNativeDriver: true,
      damping: 22,
      stiffness: 260,
      mass: 0.8,
    });
    if (visible) {
      rise.setValue(riseFrom);
      opening.start();
    }
    return () => opening.stop();
  }, [visible, rise]);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onClose}
      {...(onShow === undefined ? {} : { onShow })}
      {...(Platform.OS === "ios" && onDismiss !== undefined ? { onDismiss } : {})}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={styles.root}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close"
          onPress={onClose}
          style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]}
        />
        <Animated.View
          onAccessibilityEscape={onClose}
          style={[
            styles.sheet,
            {
              backgroundColor: colors.surface,
              borderColor: colors.border,
              paddingBottom: Math.max(insets.bottom, spacing.lg),
              transform: [{ translateY: rise }],
            },
          ]}
        >
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={[styles.grabber, { backgroundColor: colors.borderStrong }]}
          />
          {title === undefined ? null : (
            <View style={[styles.heading, { paddingHorizontal: spacing.gutter }]}>
              <AppText
                variant="headline"
                accessibilityRole="header"
                align="center"
                numberOfLines={1}
              >
                {title}
              </AppText>
              {subtitle === undefined ? null : (
                <AppText variant="footnote" color="secondary" align="center" numberOfLines={2}>
                  {subtitle}
                </AppText>
              )}
            </View>
          )}
          <ScrollView
            bounces={false}
            alwaysBounceVertical={false}
            keyboardShouldPersistTaps="handled"
            style={styles.scroll}
            contentContainerStyle={{
              paddingHorizontal: spacing.gutter,
              paddingTop: title === undefined ? spacing.sm : spacing.md,
              gap: spacing.md,
            }}
          >
            {children}
          </ScrollView>
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: "flex-end" },
  sheet: {
    maxHeight: "82%",
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    borderWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: 0,
    overflow: "hidden",
  },
  grabber: {
    width: 36,
    height: 4,
    borderRadius: 2,
    alignSelf: "center",
    marginTop: 8,
    marginBottom: 6,
  },
  heading: { gap: 2, paddingTop: 4 },
  // Sized to its content until the sheet's cap, then it scrolls.
  scroll: { flexGrow: 0, flexShrink: 1 },
});

import { maxPastedCodeLength } from "@zeke/shared/desktopSignIn";
import { useState } from "react";
import { Modal, Platform, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "../ui/AppText.tsx";
import { Banner } from "../ui/Banner.tsx";
import { Button } from "../ui/Button.tsx";
import { ScreenContainer } from "../ui/ScreenContainer.tsx";
import { TextInputField } from "../ui/TextInputField.tsx";

/**
 * "Paste sign-in code": for when the browser shows the code but does not
 * come back to the app by itself.
 */
export function PasteCodeSheet({
  visible,
  busy,
  problem,
  onSubmit,
  onClose,
}: {
  readonly visible: boolean;
  readonly busy: boolean;
  readonly problem: string | null;
  readonly onSubmit: (code: string) => void;
  readonly onClose: () => void;
}) {
  const { spacing } = useTheme();
  const [code, setCode] = useState("");
  return (
    <Modal
      visible={visible}
      animationType="slide"
      {...(Platform.OS === "ios" ? { presentationStyle: "pageSheet" as const } : {})}
      onRequestClose={onClose}
    >
      <ScreenContainer
        surface="surface"
        footer={
          <>
            <Button
              label="Sign in"
              busy={busy}
              disabled={code.trim() === ""}
              onPress={() => onSubmit(code)}
            />
            <Button label="Cancel" variant="plain" onPress={onClose} />
          </>
        }
      >
        <View style={{ gap: spacing.sm }}>
          <AppText variant="title">Paste sign-in code</AppText>
          <AppText color="secondary">
            Copy the code the browser shows after you sign in with Google, then paste it here.
          </AppText>
        </View>
        {problem === null ? null : <Banner tone="problem" message={problem} />}
        <TextInputField
          label="Sign-in code"
          value={code}
          onChangeText={setCode}
          maxLength={maxPastedCodeLength}
          autoCapitalize="none"
          multiline
          monospace
          autoFocus
        />
      </ScreenContainer>
    </Modal>
  );
}

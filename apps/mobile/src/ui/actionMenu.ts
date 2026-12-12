import { ActionSheetIOS, Alert } from "react-native";

export interface MenuItem {
  readonly label: string;
  readonly destructive?: boolean;
  readonly onPress: () => void;
}

/** iOS's action sheet over `items`, with Cancel last; nothing shows for no items. */
export const showActionMenu = (title: string, items: ReadonlyArray<MenuItem>) => {
  if (items.length === 0) {
    return;
  }
  const destructive = items.findIndex((item) => item.destructive === true);
  ActionSheetIOS.showActionSheetWithOptions(
    {
      title,
      options: [...items.map(({ label }) => label), "Cancel"],
      cancelButtonIndex: items.length,
      ...(destructive === -1 ? {} : { destructiveButtonIndex: destructive }),
    },
    (index) => {
      items[index]?.onPress();
    },
  );
};

/** iOS's text prompt, filled with `value`; `onSubmit` gets what was typed when the person chose `submitLabel`. */
export const askForText = (options: {
  readonly title: string;
  readonly message?: string;
  readonly value?: string;
  readonly submitLabel: string;
  readonly onSubmit: (text: string) => void;
}) => {
  Alert.prompt(
    options.title,
    options.message,
    [
      { text: "Cancel", style: "cancel" },
      { text: options.submitLabel, onPress: (text?: string) => options.onSubmit(text ?? "") },
    ],
    "plain-text",
    options.value ?? "",
  );
};

/** Asks before something that can't be undone; `onConfirm` runs only on `confirmLabel`. */
export const confirmDestructive = (options: {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel: string;
  readonly onConfirm: () => void;
}) => {
  Alert.alert(options.title, options.message, [
    { text: "Cancel", style: "cancel" },
    { text: options.confirmLabel, style: "destructive", onPress: options.onConfirm },
  ]);
};

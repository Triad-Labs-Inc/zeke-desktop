import { ActionSheetIOS, Alert, Platform, type TextInputProps } from "react-native";

export interface MenuItem {
  readonly label: string;
  readonly destructive?: boolean;
  readonly onPress: () => void;
}

export interface TextPromptOptions {
  readonly title: string;
  readonly message?: string;
  readonly value?: string;
  readonly submitLabel: string;
  readonly keyboardType?: TextInputProps["keyboardType"];
  readonly destructive?: { readonly label: string; readonly onPress: () => void };
  readonly onCancel?: () => void;
  readonly onSubmit: (text: string) => void;
}

export interface ActionMenuHostController {
  readonly showMenu: (title: string, items: ReadonlyArray<MenuItem>) => void;
  readonly showPrompt: (options: TextPromptOptions) => void;
  readonly dismiss: () => void;
}

let activeHost: ActionMenuHostController | null = null;
/** iOS warns when told to dismiss a sheet that is not there. */
let isSheetOpen = false;

/** Registers the Android modal host mounted in the root layout. */
export const registerActionMenuHost = (host: ActionMenuHostController): (() => void) => {
  activeHost = host;
  return () => {
    if (activeHost === host) {
      activeHost = null;
    }
  };
};

/**
 * Action menu over `items`, with Cancel last; nothing shows for no items.
 * Uses native `ActionSheetIOS` on iOS and the themed `<ActionMenuHost />`
 * bottom sheet on Android.
 */
export const showActionMenu = (title: string, items: ReadonlyArray<MenuItem>) => {
  if (items.length === 0) {
    return;
  }
  if (Platform.OS === "ios") {
    const destructive = items.findIndex((item) => item.destructive === true);
    isSheetOpen = true;
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title,
        options: [...items.map(({ label }) => label), "Cancel"],
        cancelButtonIndex: items.length,
        ...(destructive === -1 ? {} : { destructiveButtonIndex: destructive }),
      },
      (index) => {
        isSheetOpen = false;
        items[index]?.onPress();
      },
    );
    return;
  }
  if (activeHost !== null) {
    activeHost.showMenu(title, items);
    return;
  }
  Alert.alert(title, undefined, [
    ...items.map((item) => ({
      text: item.label,
      ...(item.destructive === true ? { style: "destructive" as const } : {}),
      onPress: item.onPress,
    })),
    { text: "Cancel", style: "cancel" },
  ]);
};

/** Closes the action menu, choosing nothing: what it is about is no longer the person's to see. */
export const dismissActionMenu = () => {
  if (isSheetOpen) {
    isSheetOpen = false;
    ActionSheetIOS.dismissActionSheet();
  }
  activeHost?.dismiss();
};

/**
 * Text prompt pre-filled with `value`; `onSubmit` gets what was typed when the
 * person chose `submitLabel`. Uses native `Alert.prompt` on iOS and the themed
 * `<ActionMenuHost />` dialog on Android.
 */
export const askForText = (options: TextPromptOptions) => {
  if (Platform.OS === "ios") {
    Alert.prompt(
      options.title,
      options.message,
      [
        {
          text: "Cancel",
          style: "cancel",
          ...(options.onCancel ? { onPress: options.onCancel } : {}),
        },
        ...(options.destructive === undefined
          ? []
          : [
              {
                text: options.destructive.label,
                style: "destructive" as const,
                onPress: options.destructive.onPress,
              },
            ]),
        {
          text: options.submitLabel,
          isPreferred: true,
          onPress: (text?: string) => options.onSubmit(text ?? ""),
        },
      ],
      "plain-text",
      options.value ?? "",
      options.keyboardType,
    );
    return;
  }
  activeHost?.showPrompt(options);
};

interface Confirmation {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel: string;
  readonly onConfirm: () => void;
}

const confirm = (options: Confirmation, style: "default" | "destructive") => {
  Alert.alert(options.title, options.message, [
    { text: "Cancel", style: "cancel" },
    { text: options.confirmLabel, style, onPress: options.onConfirm },
  ]);
};

/** Asks before something that can't be undone; `onConfirm` runs only on `confirmLabel`. */
export const confirmDestructive = (options: Confirmation) => confirm(options, "destructive");

/** Asks before something that changes who can open what, but deletes nothing. */
export const confirmAction = (options: Confirmation) => confirm(options, "default");

import { requireNativeView, requireOptionalNativeModule } from "expo";
import { createElement } from "react";
import { View, type ViewProps } from "react-native";

/**
 * The doc editor's container: wrap the editor's web view in it, and the
 * iOS text selection menu over that web view gains Comment, while text is
 * selected and `commentEnabled` is `true` (left out, it is off). Tapping
 * it calls `onComment`; the selection stays, for the editor to read.
 *
 * Where the native module is not built in (a build before it, or a
 * non-iOS runtime), it is a plain `View`: the menu stays as iOS makes it.
 */
export interface SelectionMenuViewProps extends ViewProps {
  readonly commentEnabled?: boolean;
  readonly onComment?: () => void;
}

/** The native view's props: its `onComment` event carries an empty `nativeEvent`. */
interface NativeSelectionMenuViewProps extends ViewProps {
  readonly commentEnabled?: boolean;
  readonly onComment?: (event: { readonly nativeEvent: Readonly<Record<string, never>> }) => void;
}

const NativeSelectionMenuView =
  requireOptionalNativeModule("SelectionMenu") === null
    ? undefined
    : requireNativeView<NativeSelectionMenuViewProps>("SelectionMenu");

export const SelectionMenuView = ({
  commentEnabled,
  onComment,
  ...viewProps
}: SelectionMenuViewProps) =>
  NativeSelectionMenuView === undefined
    ? createElement(View, viewProps)
    : createElement(NativeSelectionMenuView, {
        ...viewProps,
        ...(commentEnabled === undefined ? {} : { commentEnabled }),
        // The native event's `{ nativeEvent }` is not the caller's: it gets a plain call.
        ...(onComment === undefined ? {} : { onComment: () => onComment() }),
      });

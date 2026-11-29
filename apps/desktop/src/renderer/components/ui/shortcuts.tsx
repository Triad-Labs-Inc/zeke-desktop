import { useShortcut, useShortcutHint } from "@ui-sdk/react/shortcuts";

// ui-sdk's keyboard shortcuts, for components outside components/ui.
// `useShortcut("mod+b", handler, { when })` registers a shortcut while
// the component is mounted, on one listener for the page: `mod` is
// Command on macOS and Control elsewhere; a shortcut never runs while an
// input method is composing, nor after a key handler prevented the key's
// default; with Command or Control it runs in a text field too. `when`
// is asked at every press, so a shortcut can belong to one text box (the
// one with the focus). `useShortcutHint("mod+b")` gives the keys as this
// platform writes them (`⌘B`) and their `aria-keyshortcuts`.

export { useShortcut, useShortcutHint };

# Window & Mobile UI, Tokens, and Composer

## Design philosophy

Zeke Desktop aims for a calm, plain-language interface:

- **Quiet copy:** Plain words, no internal jargon (say Task/Working/Summary, not run/harness; show
  status only when unusual).
- **No colored left-border accent stripes** on cards or callouts — use 1px borders, spacing, and
  typography only.
- **No bundled Effect in the renderer:** Import pure helpers only from Effect-free lowercase modules
  in `@zeke/shared`.

## Tokens and component primitives

- **shadcn token conventions:** `apps/desktop/src/renderer/theme.css` holds standard shadcn/Tailwind
  4 `:root`, `.dark`, and `@theme inline` tokens so themes exported from tweakcn paste cleanly.
  Extra tokens (`--online`, `--away`, `--avatar-1`..`--avatar-6`, `--thread-tint`,
  `--border-strong`, `--clay`) live in `styles.css` so theme pastes never overwrite them. Always
  pick avatar tints deterministically via `lib/avatarTint.ts`. The mobile app copies the six tints
  into `apps/mobile/src/theme/tokens.ts` (its test reads `styles.css`) and shares the hash through
  `@zeke/shared/avatarTints`, so a teammate has one colour on both.
- **UI SDK (`@ui-sdk/react`):** Owned component wrappers live in
  `apps/desktop/src/renderer/components/ui/`. Never import `@ui-sdk/*` outside `components/ui`, and
  never add Radix, Base UI, React Aria, or shadcn CLI primitives. `packages/doc-editor` draws its
  own menus in plain React with zero third-party component libraries (enforced by `.oxlintrc.json`)
  so desktop and the mobile WebView share it cleanly.
- **Emoji picker:** `frimousse` + bundled `emojibase-data` is the one allowed third-party widget
  library beside UI SDK, also confined to `components/ui`.
- **Mobile icons (`apps/mobile/src/ui/icons.ts`):** Never import from the `lucide-react-native`
  barrel in mobile app code (enforced by `.oxlintrc.json`) — Metro does not tree-shake it.

- **Whiteboard colours (`packages/board-editor/src/boardTheme.ts`):** Items store a colour's name;
  the canvas cannot read CSS tokens, so both themes' values live in that one file, and its test holds
  text to 4.5:1. Only the tools around the canvas use the app's tokens.

## Layout and composer traps

- **Hidden workspace columns under Settings:** Settings renders as a full-window page while the
  workspace sidebar and main column stay mounted with `hidden` underneath so scroll and draft state
  survive. Any layout measurement in those columns must tolerate a measured size of `0`
  (`isLaidOut` in `lib/useListScroll.ts`).
- **Plain `<textarea>` composer with chip overlay:** The message box (`message-composer.tsx`) stays
  a plain `<textarea>` rather than `contenteditable` so undo/redo, IME composition, clipboard, and
  accessibility stay reliable; mention chips render in a synchronized underlay
  (`composer-chips.tsx`, `lib/mentionChips.ts`, `lib/usePickHistory.ts`).
- **Scroll stability without `content-visibility`:** Message rows stay laid out at their true height
  (never `content-visibility: auto`), and `MessageRow` wraps its content below the optional
  author/time heading in `[data-message-body]` so `lib/useListScroll.ts` keeps the visible body
  anchored across older-page prepends (including group merges that drop a day/author header) and
  upward layout shifts while scrolled up. Only one message row mounts its floating action bar at a
  time (`lib/messageBar.ts`).
- **Single shared pickers/viewers:** Lists share one emoji picker, one reaction tooltip, one image
  viewer, and one PDF reader rather than mounting per-row instances.

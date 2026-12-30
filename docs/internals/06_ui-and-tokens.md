# Window & Mobile UI, Tokens, and Composer

## Design philosophy

Zeke Desktop aims for a calm, plain-language interface:

- **Quiet copy:** Plain words, no internal jargon (say Task/Working/Summary, not run/harness; show
  status only when unusual). The two places for jokes, by the owner's choice, are the live line under a
  reply that is being written (`studioLiveLine.ts`) and the scene over the window in Mission Control
  (`missionScene.ts`), whose words must still be true. In the window itself steps, approvals, questions
  and errors stay plain.
- **No colored left-border accent stripes** on cards or callouts — use 1px borders, spacing, and
  typography only.
- **No bundled Effect in the renderer:** Import pure helpers only from Effect-free lowercase modules
  in `@zeke/shared`.

## Tokens and component primitives

- **shadcn token conventions:** `apps/desktop/src/renderer/theme.css` holds standard shadcn/Tailwind
  4 `:root`, `.dark`, and `@theme inline` tokens so themes exported from tweakcn paste cleanly.
  Extra tokens (such as `--online`, `--avatar-1`..`--avatar-6`, `--rail`, `--pane-border`,
  `--quiet-button`, `--inset`, `--control-border`, `--waiting`) live in `styles.css` so theme pastes never
  overwrite them. Always pick avatar tints deterministically via `lib/avatarTint.ts`. The mobile app
  has its own tokens (`apps/mobile/src/theme/tokens.ts`), and `themeTokens.test.ts` holds them, the
  six tints included, to the values in these stylesheets. It shares the hash through
  `@zeke/shared/avatarTints`, so a teammate has one colour on both.
- **Type scale:** 12px is the floor. `text-xs` and `text-sm` are Tailwind's; `styles.css` adds only the
  sizes it lacks (`--text-*`). A new one must also go in `customTextSizes` in `lib/utils.ts`, or `cn`
  takes it for a colour and drops the real one. 11px (`text-2xs`) is for count and pin numbers
  and the rail's names alone, and 10px (`text-3xs`) for a sidebar row's EXT. `test/typeScale.test.ts` fails on any `text-[13px]`; its short allowlist is for text
  drawn to fit a shape (initials, pictures of slides).
- **Three faces, three jobs:** Geist for everything read or pressed, Manrope (`font-display`) for
  titles of 20px and up, Geist Mono for code, paths and diffs. A count is Geist with `tabular-nums`.
- **The person can swap the first two** for OpenDyslexic or Geist Mono on their computer
  (`fontChoice.ts`). `data-font` on `<html>` changes `--font-sans` and `--font-display`, so anything
  that must look the same for everyone (a slide, a chart, a whiteboard, an export) names its fonts
  and never reads those tokens. OpenDyslexic is about 1.6 times as wide as Geist: a label beside
  others needs `truncate` and `min-w-0`, not just room for Geist. Size is the window's zoom, never a
  text scale: too many heights are fixed.
- **Colour says one thing each time:** ink (`--primary`) fills what a press does and outlines a chosen
  option; steel blue is only for links (`--link`), the focus, and a selection or a drop, its frame and
  its faint fill (`--ring`, `--drop`, `--slide-selection`), never for a button or decoration; what is
  counted, mentioned or commented is grey or ink; a warning is ink on
  `bg-notice`, carried by its icon and words. Clay is `--waiting`: a small dot, always beside
  words, for someone who waits for the person, and `--unread`'s ink where no words fit. Never words, an
  edge, a tint, or work under way, which is grey (`--working`). `test/contrast.test.ts` names the files that may draw it. The logo keeps its
  own graphite, white and clay as literals, so a theme never recolours it, and so do the characters in
  Mission Control (`mission-scene-art.tsx`), whose clay ring is the logo's.
- **Contrast is tested, not judged by eye:** `test/contrast.test.ts` reads the stylesheets and holds
  text to 4.5:1 and the edge of an off control to 3:1, tinted rows included, in both themes. Never
  fade muted text with an opacity (`text-muted-foreground/60`). `--accent` (a hover) and `--muted` are
  nearly one grey, so a control filled with `bg-muted` hovers to `bg-sidebar-accent`.
- **`--chart-1`..`5` match `studioChartSpec.ts`,** which draws the same charts into files: change one
  and a chart no longer looks like its export.
- **In Home's sidebar bright means new:** a read row is `--muted-foreground`, so anything added there
  starts grey (`HomeRow`), and weight, not colour alone, says unread. What shows only on hover or focus
  keeps its room, or names jump under the pointer.
- **`--control-border` is not `--input`:** an unchecked checkbox, radio or switch has only its edge to
  be found by, so it gets the darker token; darkening `--input` would outline every field.
- **Dark surfaces are told apart by lightness; light ones are mostly white:** `--background`,
  `--popover` and `--quiet-button` are one colour in light and `--card` all but is, so a wrong pick
  shows only in dark. A pane or a bar across it is `bg-background`, a box on it `bg-card`, anything floating
  `bg-popover`, a secondary button `bg-quiet-button` with a `border-input` edge. In dark `--card`
  equals `--sidebar`, so `bg-sidebar` marks nothing on a card: a strip or box there is
  `bg-card-fill`. The `.dark :is(.bg-popover, …)` rule in `styles.css` steps the border, fills,
  hover and muted text up for what sits on a floating surface, so one drawn without that class must be named in it.
  A see-through hover (`hover:bg-accent/40`) replaces a card's fill and lets the page show, which
  hides it in dark: give a card a solid `dark:hover:`.
- **An outline marks the one thing a key would act on.** A panel, list or heading that only code focuses
  (`tabIndex={-1}`) is `outline-hidden`; without a class the browser draws its own. One that Tab reaches
  goes without only while something inside it is marked, or the keyboard's place is lost.
  `test/focusRings.test.ts` checks the first half.
- **Smooth text in dark only:** `antialiased` thins Geist on a light page on macOS, so the window,
  `packages/doc-editor` and `packages/board-editor` each set it under their dark theme alone.
- **Two button heights:** 28px (`sm`) and 32px (`default`), each with its own text size, so a call
  site adds neither. The exceptions are `inline`, which takes the size of the line it sits in, and
  `onboarding`, the 40px action across an onboarding card. A row of a menu or a select is at least 32px.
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
  text to 4.5:1. Only the tools around the canvas use the app's tokens. The colours people draw with, and
  the whole look of an exported board, keep their values when the app is recoloured.

## Questions agents lay out

An agent describes a question as JSON, and `apps/desktop/src/renderer/lib/generatedUi` draws it with
json-render and our own components. What is easy to undo by accident:

- **Our checks decide, not json-render's.** json-render accepts a layout that contains itself or names
  a missing element, and lets an expression (`{ "$state": … }`) stand in for any prop.
  `checkGeneratedUi` in `@zeke/shared/generatedUi` refuses all of these, and is pure so that main can
  run the same rules. A new component or prop starts in the table in `generatedUiDefinitions.ts`;
  the checks, the agents' guide and the window's catalog all read it.
- **json-render gets a tree and nothing else:** no state, actions or navigation, though it has built-in
  ones for each. Send and Skip are the form's own buttons, and answers live in the form.
- **json-render hides a component that throws** and draws the rest, so a person could send answers
  without ever seeing one of the questions. `ElementGuard` turns that into the plain fallback instead.
- **zod must be told not to compile code before json-render loads,** or the window's Content Security
  Policy reports a violation. That is why only `jsonRender.ts` may import json-render.
- **Raise `generatedUiVersion` when an older app could not draw a new layout.** Saved questions outlive
  the app that wrote them. An older app shows a newer question's words, with a box to answer in only
  when it had to leave nothing out.

- **The line that says who asks is the app's** (`studio-question-card.tsx`): it stays outside the part
  an agent laid out, which is cut off at its edges and set in its own direction, and the `--waiting` dot
  is for the app's words alone, so no question can pass itself off as Zeke. A thread's title in that
  line is agent text too: keep it in a `<bdi>`.
- **A half-filled answer lives in `sessionStorage`** (`studioQuestionDrafts.ts`), by account,
  workspace and question: a reload keeps it, and it never reaches the Studio database, main or
  another window. Only an answer, Skip or signing out forgets it, never a question that merely left
  `questionsForPerson`: it can open again.
- **Never throw what main said about an answer:** errors from Send and Skip are reported to
  analytics, and main's reason may quote the question.

## Layout and composer traps

- **Studio's header folds, it never overlaps:** the bar is a container (`@…/page-header:`), and only
  its breadcrumb shrinks; the actions keep their width. An action added there must drop its words to
  an icon (or go into a menu) at a width where the smallest window (`windowMinimumSize`, with the
  widest sidebar) still leaves the thread's title room.
- **Anything new between a Studio thread and the window's edge goes inside the part that scrolls
  in a low window** (`short:`, the smallest window at 200% zoom), or it pushes Send out of reach.
- **Studio's sidebar never hides that a thread needs the person:** a new state that does must keep its
  thread out of "Show N more" and show on whatever folds threads away (`studioNeedsYou`), the button
  that hides the whole sidebar included.
- **Studio's sidebar shows one level of threads inside threads, but trees have any depth.** Rows,
  counts and cards all come from `studioThreadTree.ts`, so they never disagree. It never recurses, and
  keeps a place for a thread whose parent is settled, gone or in a circle with it: a thread must never
  vanish from the list. Its counts repeat the store's rule (`countThreadsInside`), which saves a read
  for each finished run; `StudioThreadSignals.test.ts` fails when only one of the two changes. Rows are
  memoized on a thread's node, so what a row is given must stay the same object
  (`StudioThreadRowContext`), and what a Threads pane row draws must be in `looksTheSame`.
- **Studio's Changes and Threads share one frame** (`StudioWorkPane`): the Threads pane belongs to a
  tree, so going to another of its threads must not remount it, or the keyboard's place and the scroll
  are lost.
- **A card of started threads comes from the threads (`spawnedByRunId`), not from the steps,** so it is
  right after a restart and whatever the harness reported.
- **A settled thread's page is there to read, and does nothing else.** What on it would make the
  thread go on asks `isStudioThreadSettled`, the one rule, and hides: the message box, answers to
  questions and approvals, picking up a task, Undo turn, commits and PRs. Settling the open thread
  leaves it open, so nothing may take "not in the list of threads" for "deleted".
- **The window lists only the newest settled threads and files.** What is missing from those lists is
  not gone: ask Main for the one thread (`studioLookups.ts`).

- **A box the person decides something in goes away, and the next one slides under the pointer:**
  give each `usePressInPlace` (`lib/pressInPlace.ts`), or a double-click decides for two.
- **A link to a thread is drawn only for one in this account and workspace**, which the window lists
  or main finds by its ID
  ([studioReferences.ts](../../apps/desktop/src/renderer/lib/studioReferences.ts)): it shows today's
  title in place of the agent's words, and anything else stays plain text, so no text can name or
  open something it makes up. What an agent read, looked through or answered in other threads shows
  outside the folded steps (`otherThreads` on a step), because the person may not expect it.
- **A text box that shares the composer's hooks must use `onValueChange`, not `onChange`:** they
  draw again between the input event's own listeners, and React then puts the old text back before
  `onChange` runs. jsdom doesn't show this; a browser loses every letter.

- **A trigger menu gets its choices as data, never from a function:** UI SDK waits 150 ms before it
  asks one, and until then shows, and takes Enter for, the choices of the text before. It never
  reorders data either, so Studio's `@` gives it rows and works out at each key what they hold
  ([useStudioMentions.ts](../../apps/desktop/src/renderer/lib/useStudioMentions.ts)). That has to be
  state the list subscribes to: React Compiler otherwise draws the old rows while Enter takes the new.
  It keeps the data it opened with, and takes new `triggers` only after its list has drawn, so the
  message box's `@` reads its people from a store
  ([mentionOffers.ts](../../apps/desktop/src/renderer/lib/mentionOffers.ts)): Slack's answer can come
  while the list is open.

- **The person can hide the sidebar's column** in every place but Settings. What only the sidebar says
  then shows above the page (`HiddenSidebarNotices`): add a new line of that kind there too.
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

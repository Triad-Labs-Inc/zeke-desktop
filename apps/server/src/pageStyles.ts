import { pageFontPath } from "./pageFonts/pageFonts.ts";

/**
 * The stylesheet of the sign-in, invite, download and release notes pages, served as its own
 * file (`pageStylePath` in `pages.ts`) so the pages' Content-Security-Policy
 * can forbid inline styles.
 *
 * The colours are the desktop window's, copied from
 * `apps/desktop/src/renderer/theme.css`. The server does not import from the
 * desktop app, so update both together. The page names a few tokens of its
 * own, because it uses some desktop colours in other places:
 *
 * | Page token       | Light     | Dark      | Desktop token                          |
 * | ---------------- | --------- | --------- | -------------------------------------- |
 * | `--page`         | `#f6f6f8` | `#151619` | light `--sidebar`, dark `--background` |
 * | `--field`        | `#ffffff` | `#1c1d21` | light `--background`, dark `--card`    |
 * | `--field-hover`  | `#efeff3` | `#26282f` | `--accent`                             |
 * | `--field-pressed` | `#e4e6ec` | `#2b2e36` | `--sidebar-accent`                    |
 * | `--field-border` | `#c5c8d0` | `#41444e` | `--input`                              |
 * | `--track`        | `#e9ebf0` | `#1c1d21` | light `--inset`, dark `--card`         |
 * | `--track-chosen` | `#ffffff` | `#2b2e36` | `--inset-chosen`                       |
 *
 * The others (`--control-border`, `--foreground`, `--muted-foreground`, `--border`, `--primary`,
 * `--primary-hover`, `--primary-pressed`, `--primary-foreground`, `--link`, `--ring`) keep the desktop's names and values.
 *
 * The theme: light values on `:root`. The dark values are written once, in
 * {@link darkTokens}, and used twice: when the system is dark and the person
 * has not chosen Light, and when they have chosen Dark. The choice is the
 * `data-theme` attribute the theme script (`pageTheme.ts`) sets on `<html>`;
 * with none, the page follows the system, with no script.
 */

/** The dark theme's tokens, the body of two rules below. */
const darkTokens = `color-scheme: dark;
    --page: #151619;
    --foreground: #ecedef;
    --muted-foreground: #9699a3;
    --border: #2b2d34;
    --primary: #ecedef;
    --primary-hover: #ffffff;
    --primary-pressed: #c5c8d0;
    --primary-foreground: #151619;
    --field: #1c1d21;
    --field-hover: #26282f;
    --field-pressed: #2b2e36;
    --field-border: #41444e;
    --control-border: #80848f;
    --track: #1c1d21;
    --track-chosen: #2b2e36;
    --track-chosen-shadow: none;
    --link: #9dbddd;
    --ring: #9dbddd;
    --logo-tile: #ffffff;
    --logo-person: #1f2024;
    --logo-shadow: drop-shadow(0 6px 16px #00000066);`;

// The Latin range of the `@fontsource-variable` files, so a browser fetches
// a font only for text it can draw.
const latinRange =
  "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, " +
  "U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD";

const fontFace = (family: string, path: string, weights: string) => `@font-face {
  font-family: "${family}";
  font-style: normal;
  font-weight: ${weights};
  font-display: swap;
  src: url("${path}") format("woff2");
  unicode-range: ${latinRange};
}`;

export const pageStyles = `${fontFace("Geist", pageFontPath("geist"), "100 900")}

${fontFace("Geist Mono", pageFontPath("geistMono"), "100 900")}

${fontFace("Manrope", pageFontPath("manrope"), "200 800")}

:root {
  color-scheme: light;
  --font-sans: "Geist", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --font-mono: "Geist Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  --font-heading: "Manrope", "Geist", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --page: #f6f6f8;
  --foreground: #1f2024;
  --muted-foreground: #5f636e;
  --border: #e3e5ea;
  --primary: #1f2024;
  --primary-hover: #34363d;
  --primary-pressed: #0f1012;
  --primary-foreground: #ffffff;
  --field: #ffffff;
  --field-hover: #efeff3;
  --field-pressed: #e4e6ec;
  --field-border: #c5c8d0;
  --control-border: #767a86;
  --track: #e9ebf0;
  --track-chosen: #ffffff;
  --track-chosen-shadow: 0 1px 2px #1f20241f;
  --link: #416181;
  --ring: #416181;
  --logo-tile: #1f2024;
  --logo-person: #ffffff;
  --logo-ring: #c2603f;
  --logo-shadow: drop-shadow(0 6px 16px #1f202426);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    ${darkTokens}
  }
}

:root[data-theme="dark"] {
  ${darkTokens}
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 48px 24px;
  background: var(--page);
  color: var(--foreground);
  font: 400 14px/22px var(--font-sans);
  -webkit-font-smoothing: antialiased;
}

/* Room under the content for the fixed theme picker (24px from the edge,
   36px high), the same above so the column stays centred: on a short
   window the last line scrolls clear of the picker. */
body.has-picker {
  padding-block: 84px;
}

.column {
  width: 100%;
  max-width: 360px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 28px;
  text-align: center;
}

.column-wide {
  max-width: 400px;
}

/* A section the script shows or hides as one, whose children are laid out
   as groups of the column. */
.group {
  display: contents;
}

.intro {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* The line under the heading, when it sits in a section of its own. */
.lede {
  margin-top: -20px;
}

h1 {
  margin: 0;
  font: 700 26px/34px var(--font-heading);
  letter-spacing: -0.01em;
}

h2 {
  margin: 0;
  font: 500 14px/22px var(--font-sans);
}

p {
  margin: 0;
}

.muted,
#status {
  color: var(--muted-foreground);
}

#status:empty {
  display: none;
}

.small {
  font-size: 13px;
  line-height: 20px;
}

.version {
  color: var(--muted-foreground);
  font: 400 12px/20px var(--font-mono);
}

.identity {
  width: 100%;
  overflow-wrap: anywhere;
}

.identity strong {
  font-weight: 600;
}

.logo {
  display: block;
  flex: none;
}

.logo-tile {
  fill: var(--logo-tile);
}

.logo-person {
  fill: var(--logo-person);
}

.logo-ring {
  stroke: var(--logo-ring);
}

.logo-large {
  filter: var(--logo-shadow);
}

button {
  width: 100%;
  height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 0 16px;
  font: 500 14px/20px var(--font-sans);
  color: var(--primary-foreground);
  background: var(--primary);
  border: 1px solid var(--primary);
  border-radius: 10px;
  cursor: pointer;
}

button svg {
  flex: none;
}

/* Google's "G" keeps its four colours on a white disc, so they read on the button. */
#continue svg,
#google svg {
  background: #ffffff;
  border-radius: 50%;
  box-shadow: 0 0 0 3px #ffffff;
}

button:not(.secondary):hover:not(:disabled),
a.download.suggested:hover {
  background: var(--primary-hover);
  border-color: var(--primary-hover);
}

button:not(.secondary):active:not(:disabled),
a.download.suggested:active {
  background: var(--primary-pressed);
  border-color: var(--primary-pressed);
}

button.secondary {
  color: var(--foreground);
  background: var(--field);
  border-color: var(--field-border);
}

button.secondary:hover:not(:disabled),
a.download:not(.suggested):hover {
  background: var(--field-hover);
}

button.secondary:active:not(:disabled),
a.download:not(.suggested):active {
  background: var(--field-pressed);
}

button:disabled {
  opacity: 0.6;
  cursor: default;
}

.fallback {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 20px;
  border-top: 1px solid var(--border);
}

.fallback p {
  font-size: 13px;
  line-height: 20px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 12px;
  text-align: left;
}

.field label {
  color: var(--muted-foreground);
  font: 500 12px/16px var(--font-sans);
}

input {
  width: 100%;
  height: 40px;
  padding: 0 12px;
  font: 400 13px/20px var(--font-mono);
  color: var(--foreground);
  background: var(--field);
  border: 1px solid var(--field-border);
  border-radius: 8px;
}

.downloads {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

a.download {
  height: 52px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 16px;
  font: 500 14px/20px var(--font-sans);
  text-align: left;
  text-decoration: none;
  color: var(--foreground);
  background: var(--field);
  border: 1px solid var(--field-border);
  border-radius: 10px;
}

a.download.suggested {
  color: var(--primary-foreground);
  background: var(--primary);
  border-color: var(--primary);
}

.suggested-note {
  flex: none;
  font: 400 13px/20px var(--font-sans);
  opacity: 0.85;
}

a.text-link {
  color: var(--link);
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 3px;
  border-radius: 4px;
}

/* The download page's "New in …" block, under the downloads. */
.whats-new {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 20px;
  border-top: 1px solid var(--border);
}

/* The release notes page: one release after another, read left to right. */
.releases {
  width: 100%;
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 28px;
  text-align: left;
}

.release {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.release-header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}

.release-header h2 {
  font: 700 18px/24px var(--font-heading);
}

.release-headline {
  font-weight: 500;
}

.release-list {
  margin: 0;
  padding-left: 20px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.release-fixed {
  margin: 0;
  color: var(--muted-foreground);
  font: 500 13px/20px var(--font-sans);
}

/* Connecting an app (\`connectedAgents/approvalPages.ts\`), read left to right. */
.column-approval {
  max-width: 440px;
  align-items: stretch;
  gap: 24px;
  text-align: left;
}

.approval-header {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.approval-title {
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-wrap: anywhere;
}

.approval-title h1 {
  font: 600 22px/28px var(--font-sans);
}

.note {
  display: block;
  color: var(--muted-foreground);
  font: 400 13px/20px var(--font-sans);
}

.return-address {
  margin-block: 4px;
  font: 600 18px/26px var(--font-sans);
  overflow-wrap: anywhere;
}

.approval-form {
  display: flex;
  flex-direction: column;
  gap: 24px;
}

.choices {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.choices:not(:last-of-type) {
  padding-bottom: 20px;
  border-bottom: 1px solid var(--border);
}

.choices h2 {
  font: 600 14px/20px var(--font-sans);
}

.choices-workspaces {
  gap: 12px;
}

.picked {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-left: 30px;
}

.option {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 12px;
  cursor: pointer;
}

.option-plain {
  gap: 10px;
}

.option:has(input:disabled) {
  cursor: default;
}

.option > span {
  min-width: 0;
  overflow-wrap: anywhere;
}

.option-label {
  display: block;
  font: 500 14px/20px var(--font-sans);
}

.option-plain .option-label {
  font-weight: 400;
}

.option input:disabled ~ span .option-label {
  color: var(--muted-foreground);
}

.mark {
  flex: none;
  margin-top: 1px;
  border-radius: 999px;
}

.mark:has(.mark-box) {
  border-radius: 5px;
}

.mark-edge {
  fill: var(--field);
  stroke: var(--control-border);
}

.mark-dot {
  fill: none;
}

.mark-check {
  fill: none;
  stroke: none;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.option input:disabled + .mark {
  opacity: 0.5;
}

.option input:checked + .mark .mark-edge {
  stroke: var(--primary);
  stroke-width: 1.5;
}

.option input:checked + .mark .mark-box {
  fill: var(--primary);
  stroke-width: 1;
}

.option input:checked + .mark .mark-dot {
  fill: var(--primary);
}

.option input:checked + .mark .mark-check {
  stroke: var(--primary-foreground);
}

.option input:focus-visible + .mark {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.actions button {
  width: auto;
  height: 36px;
  border-radius: 6px;
}

.problem {
  margin-top: -12px;
  color: var(--foreground);
  font: 500 13px/20px var(--font-sans);
}

.problem:empty,
.finished:empty {
  display: none;
}

button:focus-visible,
input:focus-visible,
a.download:focus-visible,
a.text-link:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}

.theme-picker {
  position: fixed;
  right: 24px;
  bottom: 24px;
  margin: 0;
  padding: 3px;
  display: flex;
  gap: 2px;
  background: var(--track);
  border: 1px solid var(--border);
  border-radius: 999px;
}

/* A tall approval scrolls under the picker on a narrow screen: leave it at the end. */
@media (max-width: 760px) {
  body:has(.column-approval) {
    position: relative;
  }

  .column-approval + .theme-picker {
    position: absolute;
  }
}

.theme-picker label {
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  color: var(--muted-foreground);
  border-radius: 999px;
  cursor: pointer;
}

.theme-picker label:hover {
  color: var(--foreground);
}

.theme-picker input:checked + label {
  color: var(--foreground);
  background: var(--track-chosen);
  box-shadow: var(--track-chosen-shadow);
}

.theme-picker input:focus-visible + label {
  outline: 2px solid var(--ring);
  outline-offset: 1px;
}

/* Read by screen readers, not drawn: the picker's legend, its radio
   buttons (their labels are what is drawn) and its words. */
.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}

[hidden] {
  display: none !important;
}
`;

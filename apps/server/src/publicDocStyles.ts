import { pageFontPath } from "./pageFonts/pageFonts.ts";

/**
 * The public doc page's stylesheet (`publicDocPage.ts`), served as its own
 * file so the page's Content-Security-Policy can forbid inline styles: the
 * server pages' fonts (`pageFonts/`) and the desktop window's colours (see
 * `pageStyles.ts`), a 44px strip, and one 680px column of text. Only the
 * doc's title is set in Manrope; headings in the text are Geist.
 */
export const publicDocStyles = `@font-face {
  font-family: "Geist";
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
  src: url("${pageFontPath("geist")}") format("woff2");
}

@font-face {
  font-family: "Geist Mono";
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
  src: url("${pageFontPath("geistMono")}") format("woff2");
}

@font-face {
  font-family: "Manrope";
  font-style: normal;
  font-weight: 200 800;
  font-display: swap;
  src: url("${pageFontPath("manrope")}") format("woff2");
}

:root {
  color-scheme: light;
  --font-sans: "Geist", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --font-mono: "Geist Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  --font-heading: "Manrope", "Geist", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --page: #ffffff;
  --foreground: #37352f;
  --muted-foreground: #72716e;
  --border: #e9e9e7;
  --code: #f1f1ef;
  --link: #37352f;
  --check: #2f7d5b;
}

@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --page: #191816;
    --foreground: #f2f1ef;
    --muted-foreground: #a39f9a;
    --border: #2e2c2a;
    --code: #22211f;
    --link: #f2f1ef;
    --check: #5fbf93;
  }
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  background: var(--page);
  color: var(--foreground);
  font: 400 15px/25px var(--font-sans);
  -webkit-font-smoothing: antialiased;
}

.strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  height: 44px;
  padding: 0 32px;
  background: var(--page);
  border-bottom: 1px solid var(--border);
  color: var(--muted-foreground);
  font-size: 13px;
  line-height: 18px;
}

.strip-status {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.strip-icon {
  flex: none;
}

.strip-report {
  flex: none;
  color: var(--muted-foreground);
  text-decoration: underline;
  text-underline-offset: 2px;
  text-underline-position: from-font;
}

.strip-report:hover {
  color: var(--foreground);
}

/* 680px of text: the column's width less its side padding. */
.doc {
  max-width: 744px;
  margin: 0 auto;
  padding: 56px 32px 96px;
}

.doc-title {
  margin: 0 0 24px;
  font: 700 34px/42px var(--font-heading);
  letter-spacing: -0.01em;
  overflow-wrap: anywhere;
}

.doc-body {
  overflow-wrap: anywhere;
}

.doc-body > :first-child {
  margin-top: 0;
}

.doc-body p {
  margin: 0 0 22px;
  min-height: 25px;
}

.doc-body h1,
.doc-body h2,
.doc-body h3 {
  font-family: var(--font-sans);
  margin: 28px 0 6px;
}

.doc-body h1 {
  font-size: 26px;
  font-weight: 700;
  line-height: 34px;
}

.doc-body h2 {
  font-size: 20px;
  font-weight: 600;
  line-height: 28px;
}

.doc-body h3 {
  font-size: 17px;
  font-weight: 600;
  line-height: 26px;
}

.doc-body ul,
.doc-body ol {
  margin: 0 0 22px;
  padding-left: 24px;
}

.doc-body li > p {
  margin: 0 0 4px;
}

.doc-body .task-list {
  list-style: none;
  padding-left: 0;
}

.doc-body .task-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.doc-body .task-box {
  flex: none;
  width: 16px;
  height: 16px;
  margin-top: 4px;
  border: 1.5px solid var(--muted-foreground);
  border-radius: 4px;
}

.doc-body .task-box.is-checked {
  background: var(--check);
  border-color: var(--check);
  position: relative;
}

.doc-body .task-box.is-checked::after {
  content: "";
  position: absolute;
  left: 4px;
  top: 1px;
  width: 5px;
  height: 9px;
  border: solid var(--page);
  border-width: 0 2px 2px 0;
  transform: rotate(45deg);
}

.doc-body .task-item.is-checked > .task-text {
  color: var(--muted-foreground);
  text-decoration: line-through;
}

.doc-body .task-text {
  min-width: 0;
  flex: 1;
}

.doc-body blockquote {
  margin: 0 0 22px;
  padding-left: 16px;
  border-left: 3px solid var(--border);
  color: var(--muted-foreground);
}

.doc-body code {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--code);
  font: 400 13px/20px var(--font-mono);
}

.doc-body pre {
  margin: 0 0 22px;
  padding: 14px 16px;
  border-radius: 8px;
  background: var(--code);
  overflow-x: auto;
}

.doc-body pre code {
  padding: 0;
  background: none;
  white-space: pre;
}

.doc-body hr {
  margin: 24px 0;
  border: 0;
  border-top: 1px solid var(--border);
}

.doc-body a {
  color: var(--link);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.doc-notice {
  color: var(--muted-foreground);
}

@media (max-width: 600px) {
  .strip {
    padding: 0 16px;
  }

  .doc {
    padding: 32px 16px 64px;
  }

  .doc-title {
    font-size: 28px;
    line-height: 36px;
  }
}
`;

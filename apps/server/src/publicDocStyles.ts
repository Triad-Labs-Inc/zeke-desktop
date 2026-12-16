import { docImageWidthPercents } from "@zeke/shared/docImageRules";
import { pageFontPath } from "./pageFonts/pageFonts.ts";

/**
 * One rule per width an image can be drawn at (`docImageWidthClass`): the
 * page's policy allows no inline style, so a width is a class.
 */
const imageWidthRules = docImageWidthPercents
  .map((percent) => `.doc-body .doc-image-w-${percent} {\n  width: ${percent}%;\n}`)
  .join("\n\n");

/**
 * The public doc page's stylesheet (`publicDocPage.ts`), served as its own
 * file so the page's Content-Security-Policy can forbid inline styles: the
 * server pages' fonts (`pageFonts/`) and the desktop window's colours (see
 * `pageStyles.ts`), a 44px strip, and one 680px column of text. Only the
 * doc's title is set in Manrope; headings in the text are Geist. Images
 * and link preview cards are read-only: no handle, toolbar or button.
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

.doc-body .doc-table-wrap {
  margin: 0 0 22px;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
}

.doc-body table {
  width: 100%;
  border-collapse: collapse;
  font-size: 14px;
  line-height: 22px;
}

.doc-body th,
.doc-body td {
  min-width: 96px;
  padding: 8px 12px;
  border: 1px solid var(--border);
  text-align: left;
  vertical-align: top;
}

.doc-body th {
  background: var(--code);
  font-weight: 600;
}

.doc-body td p,
.doc-body th p {
  margin: 0;
  min-height: 0;
}

.doc-body td p + p,
.doc-body th p + p {
  margin-top: 6px;
}

.doc-body .doc-cell-align-left {
  text-align: left;
}

.doc-body .doc-cell-align-center {
  text-align: center;
}

.doc-body .doc-cell-align-right {
  text-align: right;
}

.doc-body .doc-image {
  max-width: 100%;
  margin: 4px auto 22px;
}

.doc-body .doc-image-align-left {
  margin-left: 0;
  margin-right: auto;
}

.doc-body .doc-image-align-center {
  margin-left: auto;
  margin-right: auto;
}

.doc-body .doc-image-align-right {
  margin-left: auto;
  margin-right: 0;
}

.doc-body .doc-image img {
  display: block;
  max-width: 100%;
  height: auto;
  border-radius: 4px;
}

.doc-body .doc-image-align-center img {
  margin: 0 auto;
}

.doc-body .doc-image-align-right img {
  margin-left: auto;
}

.doc-body .doc-image[class*="doc-image-w-"] img {
  width: 100%;
}

${imageWidthRules}

.doc-body .doc-image-caption {
  margin-top: 6px;
  color: var(--muted-foreground);
  font-size: 13px;
  line-height: 20px;
}

.doc-body .doc-image-align-center .doc-image-caption {
  text-align: center;
}

.doc-body .doc-image-align-right .doc-image-caption {
  text-align: right;
}

.doc-body a.doc-link-preview {
  display: flex;
  gap: 16px;
  margin: 0 0 22px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 8px;
  color: var(--foreground);
  text-decoration: none;
  overflow: hidden;
}

.doc-body a.doc-link-preview:hover {
  background: var(--code);
}

.doc-body .doc-link-preview-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.doc-body .doc-link-preview-site {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--muted-foreground);
  font-size: 12px;
  line-height: 18px;
}

.doc-body .doc-link-preview-icon {
  width: 16px;
  height: 16px;
  border-radius: 3px;
  flex-shrink: 0;
}

.doc-body .doc-link-preview-title {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-body .doc-link-preview-description {
  display: -webkit-box;
  color: var(--muted-foreground);
  font-size: 13px;
  line-height: 20px;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.doc-body .doc-link-preview-image {
  width: 120px;
  height: 80px;
  border-radius: 4px;
  flex-shrink: 0;
  object-fit: cover;
}

.doc-body .doc-link-preview-plain {
  overflow-wrap: anywhere;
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

  .doc-body .doc-link-preview-image {
    display: none;
  }
}
`;

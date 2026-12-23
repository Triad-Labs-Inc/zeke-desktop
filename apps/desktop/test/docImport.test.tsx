// @vitest-environment jsdom
import {
  docFormatVersion,
  inspectYjsUpdateFormat,
  readProseMirrorDocFromYDoc,
} from "@zeke/doc-format";
import { maxMarkdownPasteChars } from "@zeke/doc-editor";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  convertImportFile,
  convertTemplateToSeed,
  docTitleFromFilename,
  formatImportErrors,
  parseHtmlToDoc,
  parseMarkdownToDoc,
  parsePlainTextToDoc,
} from "../src/renderer/lib/docImport.ts";
import { docTemplates } from "../src/renderer/lib/docTemplates.ts";

function decodeBase64(value: string): Uint8Array {
  const raw = atob(value);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function docFromSeed(snapshot: string) {
  const bytes = decodeBase64(snapshot);
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, bytes);
  return { bytes, doc: readProseMirrorDocFromYDoc(ydoc) };
}

describe("docTitleFromFilename", () => {
  it("strips supported import extensions and trims whitespace", () => {
    expect(docTitleFromFilename("Q3 Planning.md")).toBe("Q3 Planning");
    expect(docTitleFromFilename("notes.MARKDOWN")).toBe("notes");
    expect(docTitleFromFilename("Exported Page.html")).toBe("Exported Page");
    expect(docTitleFromFilename("legacy.htm")).toBe("legacy");
    expect(docTitleFromFilename("scratch.txt")).toBe("scratch");
    expect(docTitleFromFilename("  .md  ")).toBe("Untitled");
  });
});

describe("built-in starter templates", () => {
  it("bundles six curated starter templates that produce valid server-compatible seeds", () => {
    expect(docTemplates.map((t) => t.title)).toEqual([
      "Meeting Notes",
      "Project Brief",
      "Product Spec",
      "SOP Runbook",
      "Weekly Update",
      "1:1 Notes",
    ]);

    for (const template of docTemplates) {
      const converted = convertTemplateToSeed(template);
      expect(converted.ok).toBe(true);
      if (!converted.ok) continue;

      const { bytes, doc } = docFromSeed(converted.seed.snapshot);
      expect(bytes.byteLength).toBeGreaterThan(0);
      expect(bytes.byteLength).toBeLessThanOrEqual(docMaxEncodedBytes);

      const inspection = inspectYjsUpdateFormat(bytes);
      expect(inspection).not.toBeNull();
      expect(inspection?.empty).toBe(false);
      expect(inspection?.requiredFormatVersion).toBeGreaterThanOrEqual(1);
      expect(inspection?.requiredFormatVersion).toBeLessThanOrEqual(docFormatVersion);
      expect(doc.textContent.trim().length).toBeGreaterThan(0);
    }
  });
});

describe("Markdown import", () => {
  it("preserves headings H1-3, inline marks, lists, task lists, blockquotes, code blocks, tables, and safe links", () => {
    const md = [
      "# Heading 1",
      "## Heading 2",
      "### Heading 3",
      "",
      "Paragraph with **bold**, *italic*, `code`, and [Zeke](https://zeke.so).",
      "",
      "- Bullet item",
      "1. Numbered item",
      "- [x] Done task",
      "- [ ] Open task",
      "",
      "> A quoted line",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
    ].join("\n");

    const result = convertImportFile({ name: "Rich.md", extension: ".md", content: md });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { bytes, doc } = docFromSeed(result.seed.snapshot);
    const inspection = inspectYjsUpdateFormat(bytes);
    expect(inspection).not.toBeNull();
    expect(inspection?.empty).toBe(false);
    expect(inspection?.requiredFormatVersion).toBeLessThanOrEqual(docFormatVersion);

    const types = Array.from({ length: doc.childCount }, (_, index) => doc.child(index).type.name);
    expect(types).toContain("heading");
    expect(types).toContain("paragraph");
    expect(types).toContain("bulletList");
    expect(types).toContain("orderedList");
    expect(types).toContain("taskList");
    expect(types).toContain("blockquote");
    expect(types).toContain("codeBlock");
    expect(types).toContain("table");

    const serialized = JSON.stringify(doc.toJSON());
    expect(serialized).toContain('"type":"bold"');
    expect(serialized).toContain('"type":"italic"');
    expect(serialized).toContain('"type":"code"');
    expect(serialized).toContain("https://zeke.so");
  });

  it("strips unsafe link schemes from Markdown", () => {
    const doc = parseMarkdownToDoc(
      "[bad](javascript:alert(1)) and [good](https://zeke.so) and [data](data:text/html,hi)",
    );
    const serialized = JSON.stringify(doc.toJSON());
    expect(serialized).not.toContain("javascript:");
    expect(serialized).not.toContain("data:text/html");
    expect(serialized).toContain("https://zeke.so");
  });
});

describe("HTML import", () => {
  it("preserves structure and safe links while stripping script, style, iframe, unsafe links, and unstaged media", () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <style>body { color: red; }</style>
          <script>window.evil = true;</script>
        </head>
        <body>
          <h1>HTML Heading</h1>
          <h2>Subheading</h2>
          <p><strong>Bold</strong>, <em>italic</em>, <code>inline()</code>,
            <a href="https://zeke.so/docs">Safe Link</a>,
            <a href="javascript:alert('xss')">Unsafe Link</a>
          </p>
          <iframe src="https://evil.example"></iframe>
          <img src="https://example.com/pic.png" alt="ignored" />
          <ul><li>One</li><li>Two</li></ul>
          <blockquote><p>Quoted</p></blockquote>
          <table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
        </body>
      </html>
    `;

    const result = convertImportFile({ name: "Export.html", extension: ".html", content: html });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { bytes, doc } = docFromSeed(result.seed.snapshot);
    const inspection = inspectYjsUpdateFormat(bytes);
    expect(inspection).not.toBeNull();
    expect(inspection?.empty).toBe(false);
    expect(inspection?.requiredFormatVersion).toBeLessThanOrEqual(docFormatVersion);

    const text = doc.textContent;
    expect(text).toContain("HTML Heading");
    expect(text).toContain("Safe Link");
    expect(text).toContain("Unsafe Link");
    expect(text).not.toContain("window.evil");
    expect(text).not.toContain("color: red");

    const serialized = JSON.stringify(doc.toJSON());
    expect(serialized).toContain("https://zeke.so/docs");
    expect(serialized).not.toContain("javascript:");
    expect(serialized).not.toContain("docImage");
    expect(serialized).not.toContain("docLinkPreview");
  });

  it("handles empty HTML gracefully", () => {
    const doc = parseHtmlToDoc("<script>alert(1)</script>");
    expect(doc.childCount).toBeGreaterThanOrEqual(1);
    expect(doc.textContent).toBe("");
  });
});

describe("Plain text import", () => {
  it("splits paragraphs on blank lines and preserves content", () => {
    const doc = parsePlainTextToDoc("First paragraph\nline two\n\nSecond paragraph");
    expect(doc.childCount).toBe(2);
    expect(doc.child(0).textContent).toBe("First paragraphline two");
    expect(doc.child(1).textContent).toBe("Second paragraph");
  });
});

describe("Import limits and error formatting", () => {
  it("rejects files exceeding maxMarkdownPasteChars", () => {
    const result = convertImportFile({
      name: "giant.md",
      extension: ".md",
      content: "a".repeat(maxMarkdownPasteChars + 1),
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected giant.md to fail");
    expect(result.error).toContain("giant.md");
  });

  it("formats single and multiple import errors clearly", () => {
    expect(formatImportErrors([])).toBeNull();
    expect(formatImportErrors([{ name: "bad.pdf", reason: "unsupported file type." }])).toBe(
      'Could not import "bad.pdf": unsupported file type.',
    );
    expect(
      formatImportErrors([
        { name: "a.pdf", reason: "unsupported." },
        { name: "b.md", reason: "too large." },
      ]),
    ).toContain("a.pdf");
  });
});

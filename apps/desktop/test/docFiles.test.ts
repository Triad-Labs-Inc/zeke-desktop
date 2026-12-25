import { buildDocSchema, renderPublicDocHtml } from "@zeke/doc-format";
import { describe, expect, it } from "vitest";
import { downloadChoicesOf } from "../src/downloadFormats.ts";
import { downloadNameOf } from "../src/main/docFiles/downloadName.ts";
import { docPrintHtml, printDocPdf } from "../src/main/docFiles/docPdf.ts";
import { barsPng, pictureId, wholeDoc } from "./docFileFixtures.ts";

/** What people get when they download a file: its name, and a doc as a PDF. */

describe("a download's name", () => {
  it.each([
    ["Q3 board plan", "Q3 board plan.pdf"],
    ["untitled.doc.json", "Untitled.pdf"],
    ["  ", "Untitled.pdf"],
    ["...", "Untitled.pdf"],
    [".hidden", "hidden.pdf"],
    ['Q1/Q2: who?\n\tand "why"', "Q1-Q2-who and why.pdf"],
    ["../../etc/passwd", "etc-passwd.pdf"],
    ["Notes.pdf", "Notes.pdf"],
    ["v1.2 plan", "v1.2 plan.pdf"],
    ["計画 🎉", "計画 🎉.pdf"],
  ])("makes %j %j", (title, name) => {
    expect(downloadNameOf(title, "pdf")).toBe(name);
  });

  it("fits in 255 bytes for every kind, with its ending", () => {
    for (const title of ["計".repeat(100), "🎉".repeat(200), "a".repeat(1_000)]) {
      for (const { format } of Object.values(downloadChoicesOf).flat()) {
        const name = downloadNameOf(title, format);
        expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200);
        expect(name.endsWith(`.${format}`)).toBe(true);
      }
    }
    expect(downloadNameOf("con", "pdf")).toBe("_con.pdf");
    expect(downloadNameOf("photo\u202Egpj", "pdf")).toBe("photogpj.pdf");
  });

  it("is never Zeke's own JSON, for any kind", () => {
    const formats = Object.values(downloadChoicesOf).flatMap((choices) =>
      choices.map(({ format }) => format),
    );
    expect(formats).toEqual(["pdf", "md", "pptx", "pdf", "xlsx", "csv", "png", "pdf"]);
  });
});

const docWithPicture = (imageId: string) =>
  buildDocSchema().nodeFromJSON({
    type: "doc",
    content: [{ type: "docImage", attrs: { imageId } }],
  });

const images = new Map([[pictureId, barsPng()]]);

describe("a doc as a PDF", () => {
  it("prints its title and text, its pictures from the window's own addresses", async () => {
    let asked: Parameters<Parameters<typeof printDocPdf>[3] & object>[0] | undefined;
    const pdf = await printDocPdf(wholeDoc, "Plan <1>", images, async (request) => {
      asked = request;
      return new TextEncoder().encode("%PDF-1.7\n");
    });
    expect(new TextDecoder().decode(pdf)).toContain("%PDF");
    const html = asked!.html;
    expect(html).toContain('<h1 class="doc-title">Plan &lt;1&gt;</h1>');
    const [url, picture] = [...asked!.assetsByUrl!][0]!;
    expect(url).toBe(`zeke-slides-print://render/${asked!.renderToken}/assets/0`);
    expect(picture).toEqual({ bytes: barsPng(), mimeType: "image/png" });
    expect(html).toContain(`<img src="${url}"`);
    for (const part of ["loading=", "secret-comment", "<script", "http://", "javascript:"]) {
      expect(html).not.toContain(part);
    }
  });

  it("prints a private doc's picture whatever its id, which a public page would not ask for", () => {
    const doc = docWithPicture("cover-image");
    expect(docPrintHtml(doc, "", (id) => `x:${id}`)).toContain('<img src="x:cover-image"');
    expect(renderPublicDocHtml(doc, { imageUrl: (id) => `x:${id}` })).not.toContain("<img");
  });

  it("prints long code in blocks Chromium breaks into pages quickly, every line kept", () => {
    const code = Array.from({ length: 1_000 }, (_, at) => (at % 7 === 0 ? "" : `<${at}>`)).join(
      "\n",
    );
    const doc = buildDocSchema().nodeFromJSON({
      type: "doc",
      content: [{ type: "codeBlock", content: [{ type: "text", text: code }] }],
    });
    const html = docPrintHtml(doc, "", () => null);
    const printed = /<pre><code>(.*)<\/code><\/pre>/s.exec(html)![1]!;
    const blocks = printed.split("</div>").slice(0, -1);
    expect(blocks).toHaveLength(20);
    // As a page shows them: each block ends its last line, and a last line break shows nothing.
    const shown = blocks.map((block) => block.replace("<div>", "").replace(/\n$/, ""));
    expect(shown.join("\n").replaceAll("&lt;", "<").replaceAll("&gt;", ">")).toBe(code);
  });

  it("prints a picture that is not here as its caption, and refuses what is not a PDF", async () => {
    const html = docPrintHtml(wholeDoc, "", () => null);
    expect(html).not.toContain("<img");
    expect(html).not.toContain('class="doc-title"');
    expect(html).toContain("Figure 1");
    await expect(
      printDocPdf(wholeDoc, "", images, async () => new Uint8Array([1])),
    ).rejects.toThrow("not a PDF");
  });
});

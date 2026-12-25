import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { renderPublicDocHtml } from "@zeke/doc-format";
import { escapeSvgText } from "@zeke/shared";
import {
  docImageContentTypeOf,
  docImageKindOf,
  docImageWidthClass,
  docImageWidthPercents,
} from "@zeke/shared/docImageRules";
import { randomUUID } from "node:crypto";
import {
  createElectronSlidesPdfPrinter,
  type HtmlPdfPrinter,
  isValidPdfBytes,
  type StudioSlidesPrintAssetEntry,
  studioSlidesPrintProtocolScheme,
} from "../studio/studioSlidesPdfExport.ts";
import type { DocFileImages } from "./docFile.ts";

/**
 * A doc as a PDF: the HTML of its public page, which holds nothing of the
 * doc but escaped text, printed in the hidden window decks are printed in.
 * That window runs no scripts and reaches nothing but the pictures given
 * here. It has the computer's own fonts only.
 */

/** A long doc takes Chromium longer than a deck may. */
const printTimeoutMs = 180_000;

const widthRules = docImageWidthPercents
  .map((percent) => `.${docImageWidthClass(percent)}{width:${percent}%}`)
  .join("");

const styles = `@page{size:A4;margin:20mm 21mm}
*{box-sizing:border-box}
html{-webkit-print-color-adjust:exact}
body{margin:0;color:#37352f;font:11pt/1.55 "Helvetica Neue",Helvetica,Arial,sans-serif;overflow-wrap:anywhere}
h1,h2,h3{line-height:1.3;margin:1.5em 0 .4em;break-after:avoid}
h1{font-size:17pt}h2{font-size:14pt}h3{font-size:12pt}
.doc-title{font-size:24pt;margin:0 0 .7em}
p{margin:0 0 .8em;min-height:1em;orphans:2;widows:2}
ul,ol{margin:0 0 .8em;padding-left:1.7em}
li>p{margin-bottom:.25em}li>ul,li>ol{margin-bottom:.25em}
.task-list{list-style:none;padding-left:0}
.task-item{display:flex;gap:.6em}.task-text{flex:1;min-width:0}.task-text>*{margin-bottom:.25em}
.task-box{flex:none;width:11pt;height:11pt;margin-top:2.5pt;border:1.2pt solid #72716e;border-radius:2.5pt;position:relative}
.task-box.is-checked{background:#2f7d5b;border-color:#2f7d5b}
.task-box.is-checked::after{content:"";position:absolute;left:2.6pt;top:.4pt;width:3pt;height:5.6pt;border:solid #fff;border-width:0 1.4pt 1.4pt 0;transform:rotate(45deg)}
blockquote{margin:0 0 .8em;padding-left:1em;border-left:2pt solid #d9d9d6;color:#595959}
code,pre{font-family:Menlo,Consolas,monospace;font-size:9pt;background:#f1f1ef}
code{padding:.1em .35em;border-radius:3pt}
pre{margin:0 0 .9em;padding:.9em 1em;border-radius:5pt;white-space:pre-wrap}
pre code{padding:0;font-size:inherit}
hr{margin:1.6em 0;border:0;border-top:1px solid #d9d9d6}
a{color:inherit;text-decoration:underline;text-underline-offset:2px}
table{width:100%;margin:0 0 .9em;border-collapse:collapse;font-size:10pt}
tr{break-inside:avoid}
th,td{padding:.45em .7em;border:1px solid #d9d9d6;text-align:left;vertical-align:top}
th{background:#f1f1ef;font-weight:600}
td p,th p{margin:0}td p+p,th p+p{margin-top:.4em}
.doc-cell-align-center{text-align:center}.doc-cell-align-right{text-align:right}
.doc-image{max-width:100%;margin:.3em auto 1em;break-inside:avoid}
.doc-image img{display:block;max-width:100%;max-height:235mm;width:auto;height:auto;margin:0 auto}
.doc-image[class*="doc-image-w-"] img{width:100%;object-fit:contain}
.doc-image-align-left{margin-left:0}.doc-image-align-right{margin-right:0}
.doc-image-align-left img{margin-left:0}.doc-image-align-right img{margin-right:0}
.doc-image-caption{margin-top:.4em;color:#595959;font-size:9.5pt;text-align:center}
.doc-image-align-left .doc-image-caption{text-align:left}
.doc-image-align-right .doc-image-caption{text-align:right}
${widthRules}`;

/** Chromium takes minutes to break one block of very many lines into pages; blocks of so many it does at once. */
const codeLinesTogether = 50;

/** Code in blocks of lines, looking the same. No tag in here is the doc's: its text is escaped. */
const inBlocksOfLines = (html: string): string =>
  html.replace(/<pre><code>([^<]*)<\/code><\/pre>/g, (whole, code: string) => {
    const lines = code.split("\n");
    if (lines.length <= codeLinesTogether) return whole;
    let blocks = "";
    for (let at = 0; at < lines.length; at += codeLinesTogether) {
      // A line break at a block's end shows only when another line follows it.
      const text = lines.slice(at, at + codeLinesTogether).join("\n");
      blocks += `<div>${text}${text.endsWith("\n") || text === "" ? "\n" : ""}</div>`;
    }
    return `<pre><code>${blocks}</code></pre>`;
  });

export const docPrintHtml = (
  doc: ProseMirrorNode,
  title: string,
  imageUrl: (imageId: string) => string | null,
): string => {
  // Printed at once: a picture further down must not wait to be scrolled to.
  const body = inBlocksOfLines(
    renderPublicDocHtml(doc, { imageUrl, isImageId: () => true }).replaceAll(' loading="lazy"', ""),
  );
  const name = escapeSvgText(title);
  const heading = name === "" ? "" : `<h1 class="doc-title">${name}</h1>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${name}</title><style>${styles}</style></head><body>${heading}${body}</body></html>`;
};

/** `doc` as a PDF, under `title`; a picture that is not in `images` leaves only its caption. */
export const printDocPdf = async (
  doc: ProseMirrorNode,
  title: string,
  images: DocFileImages,
  printer: HtmlPdfPrinter = createElectronSlidesPdfPrinter({ timeoutMs: printTimeoutMs }),
): Promise<Uint8Array> => {
  const renderToken = randomUUID();
  const urls = new Map<string, string>();
  const assetsByUrl = new Map<string, StudioSlidesPrintAssetEntry>();
  for (const [imageId, bytes] of images) {
    const kind = docImageKindOf(bytes);
    if (kind === null) continue;
    const url = `${studioSlidesPrintProtocolScheme}://render/${renderToken}/assets/${urls.size}`;
    urls.set(imageId, url);
    assetsByUrl.set(url, { bytes, mimeType: docImageContentTypeOf(kind) });
  }
  const html = docPrintHtml(doc, title, (imageId) => urls.get(imageId) ?? null);
  const pdf = await printer({ html, renderToken, assetsByUrl });
  if (!isValidPdfBytes(pdf)) throw new Error("The printed doc is not a PDF.");
  return pdf;
};

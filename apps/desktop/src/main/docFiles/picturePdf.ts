import { escapeSvgText } from "@zeke/shared";
import { randomUUID } from "node:crypto";
import {
  type HtmlPdfPrinter,
  isValidPdfBytes,
  studioSlidesPrintProtocolScheme,
} from "../studio/studioSlidesPdfExport.ts";

/** A PNG on one PDF page of `page`'s size, in inches. */
export const printPicturePdf = async (
  printer: HtmlPdfPrinter,
  {
    title,
    png,
    page,
  }: {
    readonly title: string;
    readonly png: Uint8Array;
    readonly page: { readonly width: number; readonly height: number };
  },
): Promise<Uint8Array> => {
  const renderToken = randomUUID();
  const picture = `${studioSlidesPrintProtocolScheme}://render/${renderToken}/assets/0`;
  const [width, height] = [`${page.width}in`, `${page.height}in`];
  const html = [
    `<!doctype html><html><head><meta charset="utf-8"><title>${escapeSvgText(title)}</title>`,
    `<style>@page{size:${width} ${height};margin:0}html,body{margin:0;height:${height};overflow:hidden}`,
    `img{display:block;width:${width};height:${height}}</style></head>`,
    `<body><img alt="" src="${picture}"></body></html>`,
  ].join("");
  const assetsByUrl = new Map([[picture, { bytes: png, mimeType: "image/png" }]]);
  const pdf = await printer({ html, renderToken, assetsByUrl });
  if (!isValidPdfBytes(pdf)) throw new Error("The printed page is not a PDF.");
  return pdf;
};

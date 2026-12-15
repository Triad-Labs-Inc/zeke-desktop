// The Office (`.xlsx` / `.pptx`) parser worker entry, built inline (`?worker&inline`)
// and started from a `blob:` URL so it inherits the window's Content Security Policy
// (`script-src 'self'; connect-src 'self'`).
//
// Import order is load-bearing: `pdfWorkerNetwork.ts` strips every network API
// (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `importScripts`, etc.)
// from `globalThis` BEFORE any ZIP/XML/XLSX/PPTX parser module runs.
import { networkLeft } from "../pdfWorkerNetwork.ts";
import { OfficeParseError, type OfficeParseErrorCode } from "../../../office/ooxmlZip.ts";
import { parsePptxDeck, type ParsedPptxDeck } from "../../../office/parsePptx.ts";
import { parseXlsxWorkbook } from "../../../office/parseXlsx.ts";
import {
  officeWorkerRefused,
  type OfficeWorkerRequest,
  type OfficeWorkerResponse,
} from "./officeWorkerProtocol.ts";

const collectPptxTransferables = (deck: ParsedPptxDeck): Array<Transferable> => {
  const buffers = new Set<ArrayBuffer>();
  for (const slide of deck.slides) {
    for (const el of slide.elements) {
      if (el.kind === "image" && el.bytes.buffer instanceof ArrayBuffer) {
        buffers.add(el.bytes.buffer);
      }
    }
  }
  return Array.from(buffers);
};

if (networkLeft.length > 0) {
  postMessage(officeWorkerRefused);
  close();
} else {
  self.addEventListener("message", (event: MessageEvent<OfficeWorkerRequest>) => {
    const request = event.data;
    if (request === undefined || request === null || typeof request.id !== "number") {
      return;
    }

    const handle = async () => {
      try {
        if (request.kind === "xlsx") {
          const workbook = await parseXlsxWorkbook(request.bytes);
          const response: OfficeWorkerResponse = {
            id: request.id,
            ok: true,
            kind: "xlsx",
            workbook,
          };
          postMessage(response);
        } else {
          const deck = await parsePptxDeck(request.bytes);
          const response: OfficeWorkerResponse = {
            id: request.id,
            ok: true,
            kind: "pptx",
            deck,
          };
          postMessage(response, { transfer: collectPptxTransferables(deck) });
        }
      } catch (error) {
        const code: OfficeParseErrorCode =
          error instanceof OfficeParseError ? error.code : "worker_failed";
        const message = error instanceof Error ? error.message : "Could not parse Office document.";
        const response: OfficeWorkerResponse = {
          id: request.id,
          ok: false,
          code,
          message,
        };
        postMessage(response);
      }
    };

    void handle();
  });
}

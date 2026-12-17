import type { OfficeParseErrorCode } from "../../../office/ooxmlZip.ts";
import type { ParsedPptxDeck } from "../../../office/parsePptx.ts";
import type { ParsedXlsxWorkbook } from "../../../office/parseXlsx.ts";

/**
 * Pure protocol constants and message types shared between `officeClient.ts`
 * (window thread) and `officeWorker.ts` (`blob:` worker thread).
 * Kept separate from `officeWorker.ts` so importing this file never triggers
 * `pdfWorkerNetwork.ts` in the renderer window.
 */

export const officeWorkerRefused = "zeke-office-worker-refused";

export type OfficeWorkerRequest =
  | {
      readonly id: number;
      readonly kind: "pptx";
      readonly bytes: Uint8Array;
    }
  | {
      readonly id: number;
      readonly kind: "xlsx";
      readonly bytes: Uint8Array;
    };

export type OfficeWorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly kind: "pptx";
      readonly deck: ParsedPptxDeck;
    }
  | {
      readonly id: number;
      readonly ok: true;
      readonly kind: "xlsx";
      readonly workbook: ParsedXlsxWorkbook;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly code: OfficeParseErrorCode;
      readonly message: string;
    };

import { parentPort as workerParentPort } from "node:worker_threads";
import { checkThreadSearchFile } from "./store/studioThreadSearchCheck.ts";
import { extractIndexableTextAsync } from "./studioTextExtract.ts";

/**
 * Isolated off-thread / utility-process entry (`out/main/studioIndexWorker.js`)
 * for bounded Studio library file text extraction (PDF, Markdown, CSV, JSON,
 * code, SVG source, and plain text up to 256 KB), and for checking a thread
 * search index, which reads all of it.
 *
 * Runtime transport:
 * - In Electron (dev and packaged `app.asar`), launched via `utilityProcess.fork(...)`
 *   and communicates over `process.parentPort`.
 * - In plain Node / Vitest tests, launched via `node:worker_threads` and
 *   communicates over `workerParentPort`.
 */

interface ExtractRequestMessage {
  readonly id: number;
  readonly filePath: string;
  readonly containmentRoot?: string;
  readonly relativePath: string;
  readonly mimeType: string;
}

const isExtractRequest = (value: unknown): value is ExtractRequestMessage =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  typeof value.id === "number" &&
  "filePath" in value &&
  typeof value.filePath === "string" &&
  (!("containmentRoot" in value) ||
    value.containmentRoot === undefined ||
    typeof value.containmentRoot === "string") &&
  "relativePath" in value &&
  typeof value.relativePath === "string" &&
  "mimeType" in value &&
  typeof value.mimeType === "string";

interface CheckRequestMessage {
  readonly id: number;
  readonly searchFilePath: string;
}

const isCheckRequest = (value: unknown): value is CheckRequestMessage =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  typeof value.id === "number" &&
  "searchFilePath" in value &&
  typeof value.searchFilePath === "string";

const handleRequest = (raw: unknown, reply: (message: unknown) => void) => {
  if (isCheckRequest(raw)) {
    reply({ id: raw.id, searchFile: checkThreadSearchFile(raw.searchFilePath) });
    return;
  }
  if (!isExtractRequest(raw)) {
    return;
  }
  void extractIndexableTextAsync(raw.filePath, raw.relativePath, raw.mimeType, raw.containmentRoot)
    .then((text) => {
      reply({ id: raw.id, text });
    })
    .catch(() => {
      reply({ id: raw.id, text: "" });
    });
};

const electronPort = process.parentPort;
if (electronPort !== undefined) {
  electronPort.on("message", (event: { readonly data: unknown }) => {
    handleRequest(event.data, (message) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron ParentPort.postMessage takes no targetOrigin
      electronPort.postMessage(message);
    });
  });
} else if (workerParentPort !== null) {
  const nodePort = workerParentPort;
  nodePort.on("message", (raw: unknown) => {
    handleRequest(raw, (message) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads MessagePort.postMessage takes no targetOrigin
      nodePort.postMessage(message);
    });
  });
}

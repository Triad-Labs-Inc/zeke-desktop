import { parentPort as workerParentPort } from "node:worker_threads";
import { extractArtifactIndexText } from "./studioArtifactExtract.ts";

/**
 * Isolated off-thread / utility-process entry (`out/main/studioIndexWorker.js`)
 * for bounded Studio deliverable text extraction (`.pptx`, `.xlsx`, `.pdf`,
 * Markdown, CSV, code, and text up to 256 KB).
 *
 * Runtime transport:
 * - In Electron (dev and packaged `app.asar` with `onlyLoadAppFromAsar: true`),
 *   launched via `utilityProcess.fork(...)` and communicates over `process.parentPort`.
 * - In plain Node / Vitest tests, launched via `node:worker_threads` and
 *   communicates over `workerParentPort`.
 */

interface ExtractRequestMessage {
  readonly id: number;
  readonly snapshotPath: string;
  readonly relativePath: string;
  readonly mimeType: string;
}

const isExtractRequest = (value: unknown): value is ExtractRequestMessage =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  typeof value.id === "number" &&
  "snapshotPath" in value &&
  typeof value.snapshotPath === "string" &&
  "relativePath" in value &&
  typeof value.relativePath === "string" &&
  "mimeType" in value &&
  typeof value.mimeType === "string";

const handleRequest = (raw: unknown, reply: (message: unknown) => void) => {
  if (!isExtractRequest(raw)) {
    return;
  }
  void extractArtifactIndexText(raw.snapshotPath, raw.relativePath, raw.mimeType)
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

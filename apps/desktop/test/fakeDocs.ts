import type { DocsViewEncoded } from "@zeke/shared";
import type { DocsZekeApi, DocSessionEvent } from "../src/docsIpc.ts";

/**
 * Docs' part of the fake `window.zeke` (`stubZeke`): no workspace's docs,
 * every action refused with one sentence, and no doc opens. The window has
 * no docs screen yet; `docUpdates` records what it would send, and
 * `pushDocSessionEvent` reaches its listeners.
 */
export function fakeDocsApi() {
  const view: DocsViewEncoded = { _tag: "DocsView", workspace: null };
  const refused = { status: "error", message: "Not in this test." } as const;
  const docUpdates: Array<{ readonly sessionId: string; readonly update: Uint8Array }> = [];
  const sessionListeners = new Set<(event: DocSessionEvent) => void>();
  const api: DocsZekeApi = {
    docs: () => Promise.resolve(view),
    refreshDocs: () => Promise.resolve(view),
    createDoc: () => Promise.resolve(refused),
    renameDoc: () => Promise.resolve(refused),
    moveDoc: () => Promise.resolve(refused),
    deleteDoc: () => Promise.resolve(refused),
    createDocFolder: () => Promise.resolve(refused),
    renameDocFolder: () => Promise.resolve(refused),
    deleteDocFolder: () => Promise.resolve(refused),
    getDocDetails: () => Promise.resolve(refused),
    shareDoc: () => Promise.resolve(refused),
    unshareDoc: () => Promise.resolve(refused),
    openDoc: () => Promise.resolve(refused),
    closeDoc: () => Promise.resolve(),
    sendDocUpdate: (sessionId, update) => {
      docUpdates.push({ sessionId, update });
    },
    saveUnsentDocCopy: () => Promise.resolve(refused),
    discardUnsentDocUpdates: () => Promise.resolve(refused),
    onDocsChanged: () => () => {},
    onDocSessionEvent: (listener) => {
      sessionListeners.add(listener);
      return () => {
        sessionListeners.delete(listener);
      };
    },
  };
  const pushDocSessionEvent = (event: DocSessionEvent) => {
    for (const listener of sessionListeners) {
      listener(event);
    }
  };
  return { api, docUpdates, pushDocSessionEvent };
}

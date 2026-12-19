import {
  copyTitleOf,
  type DocSyncNotices,
  docUploadWithinMillis,
  isRescueCopyTooLarge,
  makeDocRescueUpload,
} from "@zeke/doc-sync";
import type { DocKind } from "@zeke/shared/docRules";
import type { ApiClient } from "./apiClient.ts";
import type { DocSocketFactory } from "./docConnection.ts";
import { mobileDocLiveSocketUrl } from "./docKindsRoutes.ts";
import type { DocsAnswer } from "./docs.ts";
import type { SetTimer } from "./liveRoom.ts";
import type { Doc } from "./wire.ts";

/**
 * "Save as a new private doc" on the phone: a new doc is created, the
 * rescued copy (the unsent edits merged with the cached snapshot) is
 * uploaded into its room in one shot, and a doc that could not be filled
 * is deleted again, so the person never finds an empty copy. What the
 * upload sends and waits for is `docRescue.ts` in `@zeke/doc-sync`; this
 * runs it over the phone's socket and server calls, as the desktop app's
 * `docRescue.ts` does over its own.
 *
 * Nothing here throws, and nothing logs an id, a title or a doc's bytes.
 */

export interface DocRescueOptions {
  readonly api: Pick<ApiClient, "createDoc" | "deleteDoc">;
  readonly openSocket: DocSocketFactory;
  readonly setTimer: SetTimer;
  readonly serverOrigin: string;
  readonly token: string;
  readonly workspaceId: string;
  /** The rescued doc's title; the copy is titled "<title> (copy)". */
  readonly title: string;
  /** The rescued copy: one Yjs update. */
  readonly bytes: Uint8Array;
  /** The rescued doc's kind: the copy is one of the same kind. A prose doc when left out. */
  readonly kind?: DocKind;
  readonly notices: Pick<DocSyncNotices, "copyFailed" | "copyTooLarge">;
}

/**
 * Whether the room of the doc `docId` stored `update` as its content,
 * within `docUploadWithinMillis` from connecting to its `Ack`. Never
 * rejects; the socket is closed whatever happens.
 */
const uploadDocState = (
  options: DocRescueOptions,
  docId: string,
  update: Uint8Array,
): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    let settled = false;
    let socket: { readonly close: (code?: number) => void } | undefined;
    let cancelTimer: (() => void) | undefined;
    const settle = (stored: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      cancelTimer?.();
      socket?.close(1000);
      resolve(stored);
    };
    cancelTimer = options.setTimer(() => settle(false), docUploadWithinMillis);
    try {
      const upload = makeDocRescueUpload(update);
      const opened = options.openSocket(
        mobileDocLiveSocketUrl(options.serverOrigin, options.workspaceId, docId),
        options.token,
        {
          onOpen: () => undefined,
          onBinary: (bytes) => {
            if (settled) {
              return;
            }
            try {
              const step = upload.receive(bytes);
              if (step.kind === "send") {
                opened.sendBinary(step.frame);
              } else if (step.kind !== "wait") {
                settle(step.kind === "done");
              }
            } catch {
              settle(false);
            }
          },
          // The heartbeat's `pong` is all text says; an upload sends no ping.
          onText: () => undefined,
          onClose: () => settle(false),
        },
      );
      socket = opened;
      if (settled) {
        opened.close(1000);
      }
    } catch {
      settle(false);
    }
  });

/** Deletes the empty copy; a failure leaves it, and the person can delete it from the list. */
const deleteQuietly = async (options: DocRescueOptions, docId: string) => {
  try {
    await options.api.deleteDoc(options.token, options.workspaceId, docId);
  } catch {
    // Nothing more to do: the edits stay on the phone for another try.
  }
};

/**
 * Creates a new Private doc of the same kind titled "`title` (copy)" in the
 * workspace and uploads `bytes` as its content. Answers the new doc, or a calm sentence;
 * a doc that could not be filled is deleted again.
 */
export const saveRescueCopy = async (options: DocRescueOptions): Promise<DocsAnswer<Doc>> => {
  const failed = { status: "error", message: options.notices.copyFailed } as const;
  if (isRescueCopyTooLarge(options.bytes)) {
    return { status: "error", message: options.notices.copyTooLarge };
  }
  let created: Awaited<ReturnType<DocRescueOptions["api"]["createDoc"]>>;
  try {
    created = await options.api.createDoc(options.token, options.workspaceId, {
      title: copyTitleOf(options.title),
      ...(options.kind === undefined || options.kind === "doc" ? {} : { kind: options.kind }),
    });
  } catch {
    return failed;
  }
  if (!created.ok) {
    return failed;
  }
  const copy = created.value;
  if (!(await uploadDocState(options, copy.id, options.bytes))) {
    // An empty copy helps nobody; the edits stay on the phone for another try.
    await deleteQuietly(options, copy.id);
    return failed;
  }
  return { status: "done", value: copy };
};

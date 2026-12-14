import { maxFilesPerMessage } from "@zeke/shared/messageFileRules";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { PickedFile } from "../lib/fileModel.ts";
import type { MessageFile } from "../lib/wire.ts";
import {
  pickDocuments,
  pickFromLibrary,
  type PickResult,
  takePhoto,
} from "../platform/filePickers.ts";
import { useChatServices } from "../state/AppSessionProvider.tsx";
import { type UploadPlace, uploadsIn } from "../state/uploadController.ts";
import type { ActionResult } from "../state/workspaceController.ts";
import type { AttachSource, ComposerAttachments } from "../ui/MessageComposer.tsx";

/**
 * The files attached in one message box (a channel's, or a thread's
 * reply box): picked from the photo library, the camera or the Files app,
 * uploaded at once, and sent with the message. Leaving the box removes
 * the files it still holds, on the server too, once no other screen has
 * the same box open (a search result opened over its own channel).
 */
export const useAttachments = (channelId: string, parentMessageId: string | null) => {
  const { uploads } = useChatServices();
  const place: UploadPlace = useMemo(
    () => ({ channelId, parentMessageId }),
    [channelId, parentMessageId],
  );
  const snapshot = useSyncExternalStore(uploads.subscribe, uploads.getSnapshot);
  const staged = useMemo(() => uploadsIn(snapshot, place), [snapshot, place]);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => uploads.openPlace(place), [uploads, place]);

  const attach = useCallback(
    async (source: AttachSource) => {
      const room = maxFilesPerMessage - uploadsIn(uploads.getSnapshot(), place).length;
      if (room <= 0) {
        setProblem(`A message holds at most ${String(maxFilesPerMessage)} files.`);
        return;
      }
      const picked: PickResult =
        source === "library"
          ? await pickFromLibrary(room)
          : source === "camera"
            ? await takePhoto()
            : await pickDocuments();
      if (picked.kind === "canceled") {
        return;
      }
      if (picked.kind === "problem") {
        setProblem(picked.problem);
        return;
      }
      const added = await uploads.add(place, picked.files);
      setProblem(added.problems.length === 0 ? null : added.problems.join(" "));
    },
    [uploads, place],
  );

  const attachPicked = useCallback(
    async (files: ReadonlyArray<PickedFile>) => {
      if (files.length === 0) {
        return;
      }
      const added = await uploads.add(place, files);
      setProblem(added.problems.length === 0 ? null : added.problems.join(" "));
    },
    [uploads, place],
  );

  /**
   * Sends with the box's ready files: `work` gets them, and they go back in
   * the box when it fails. Refused while a file is uploading or failed.
   */
  const sendWith = useCallback(
    async (
      work: (files: ReadonlyArray<MessageFile>) => Promise<ActionResult>,
    ): Promise<ActionResult> => {
      const taken = uploads.takeReady(place);
      if (!taken.ok) {
        return taken;
      }
      try {
        const result = await work(taken.files);
        if (result.ok) {
          taken.sent();
        } else {
          taken.restore();
        }
        return result;
      } catch (error) {
        taken.restore();
        throw error;
      }
    },
    [uploads, place],
  );

  const attachments: ComposerAttachments = useMemo(
    () => ({
      staged,
      problem,
      onAttach: (source) => {
        void attach(source);
      },
      onRemove: uploads.remove,
      onRetry: uploads.retry,
      onDismissProblem: () => setProblem(null),
    }),
    [staged, problem, attach, uploads],
  );
  return { attachments, sendWith, attachPicked };
};

import type { BoardPictureHost } from "@zeke/board-editor";
import { docImageMaxBytes, docImageUrl } from "@zeke/shared/docImageRules";
import { useMemo } from "react";

/** Said when the main process does not answer an upload. */
const notAdded = "Zeke could not add that picture. Try again in a moment.";

/**
 * A whiteboard's pictures, kept as the doc's images (`doc_images`), as a
 * deck's are. Each is drawn from its doc image address, one just added too:
 * main then holds its bytes, which a rescue copy needs (`rescuePictures.ts`).
 * `say` hears why a picture was refused, and `null` once one is taken.
 */
export function useBoardPictures(
  place: { readonly accountId: string; readonly workspaceId: string; readonly docId: string },
  say: (problem: string | null) => void,
): BoardPictureHost {
  const { accountId, workspaceId, docId } = place;
  return useMemo(
    () => ({
      resolve: (imageId) =>
        Promise.resolve(docImageUrl({ accountId, workspaceId, docId, imageId })),
      upload: async (file) => {
        // Before its bytes are read; main and the server check them again.
        if (file.size > docImageMaxBytes) {
          say("This picture is over 25 MB.");
          return null;
        }
        const answer = await file
          .arrayBuffer()
          .then((bytes) =>
            window.zeke.uploadDocImage({
              accountId,
              workspaceId,
              docId,
              bytes: new Uint8Array(bytes),
            }),
          )
          .catch(() => ({ status: "error", message: notAdded }) as const);
        if (answer.status === "error") {
          say(answer.message);
          return null;
        }
        say(null);
        const { id: assetId, width, height } = answer.value.image;
        return { assetId, width, height };
      },
    }),
    [accountId, workspaceId, docId, say],
  );
}

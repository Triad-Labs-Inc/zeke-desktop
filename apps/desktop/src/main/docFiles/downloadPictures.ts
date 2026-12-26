import { Effect } from "effect";

/** The most bytes of pictures held at once to make one download. */
export const downloadPicturesMaxBytes = 96 * 1024 * 1024;

/** How many pictures are read from the server at once. */
const picturesAtOnce = 4;

/**
 * The pictures `imageIds` name, each read by `read` (`null` when it is not
 * there), up to `maxBytes` of them together. From the first that no longer
 * fits none is read: say what is missing with {@link picturesLeftOut}.
 */
export const readDownloadPictures = <Picture extends { readonly bytes: Uint8Array }>(
  imageIds: Iterable<string>,
  read: (imageId: string) => Effect.Effect<Picture | null>,
  maxBytes = downloadPicturesMaxBytes,
): Effect.Effect<ReadonlyMap<string, Picture>> =>
  Effect.suspend(() => {
    const held = new Map<string, Picture>();
    let left = maxBytes;
    let isFull = false;
    return Effect.forEach(
      new Set(imageIds),
      (imageId) =>
        Effect.suspend(() => (isFull ? Effect.succeed(null) : read(imageId))).pipe(
          Effect.map((picture) => {
            if (picture === null || isFull) return;
            if (picture.bytes.byteLength > left) {
              isFull = true;
              return;
            }
            left -= picture.bytes.byteLength;
            held.set(imageId, picture);
          }),
        ),
      { concurrency: picturesAtOnce, discard: true },
    ).pipe(Effect.as(held));
  });

/** What a download says when it is made without some of its pictures; nothing when it has them all. */
export const picturesLeftOut = (count: number): ReadonlyArray<string> =>
  count === 0
    ? []
    : [
        count === 1
          ? "1 picture isn’t in the file. It couldn’t be loaded, or was too large to add."
          : `${count} pictures aren’t in the file. They couldn’t be loaded, or were too large to add.`,
      ];

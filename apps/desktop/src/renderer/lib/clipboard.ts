/**
 * Puts `text` on the system clipboard through the page's own clipboard
 * API, which Electron allows a focused page by default. Says whether it
 * did; a failure goes to the log as `failureLog`, a fixed sentence, never
 * with the text, which may be someone's message.
 */
export const copyToClipboard = (text: string, failureLog: string): Promise<boolean> =>
  // Through a Promise, so a page without the API fails the same way.
  Promise.resolve()
    .then(() => navigator.clipboard.writeText(text))
    .then(
      () => true,
      () => {
        console.error(failureLog);
        return false;
      },
    );

/**
 * The same with `html` beside `text`: a doc or an email takes the HTML, with
 * its headings and lists, and a code editor the text.
 */
export const copyRichToClipboard = (
  text: string,
  html: string,
  failureLog: string,
): Promise<boolean> =>
  Promise.resolve()
    .then(() =>
      navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": new Blob([text], { type: "text/plain" }),
          "text/html": new Blob([html], { type: "text/html" }),
        }),
      ]),
    )
    .then(
      () => true,
      () => copyToClipboard(text, failureLog),
    );

/**
 * Copies the picture `image` shows, as the main process copies the image
 * under a point of the window (`copyImageAt`, Electron's own Copy Image):
 * a canvas could not read it, the `zeke-file:` scheme being another
 * origin. The point is the middle of the part of it on screen. Says
 * whether it did; a failure goes to the log as `failureLog`.
 */
export const copyImageOnScreen = (
  image: Element,
  copyImageAt: (x: number, y: number) => Promise<boolean>,
  failureLog: string,
): Promise<boolean> => {
  const box = image.getBoundingClientRect();
  const left = Math.max(box.left, 0);
  const top = Math.max(box.top, 0);
  const right = Math.min(box.right, window.innerWidth);
  const bottom = Math.min(box.bottom, window.innerHeight);
  return Promise.resolve()
    .then(() =>
      right > left && bottom > top
        ? copyImageAt(Math.round((left + right) / 2), Math.round((top + bottom) / 2))
        : false,
    )
    .catch(() => false)
    .then((done) => {
      if (!done) {
        console.error(failureLog);
      }
      return done;
    });
};

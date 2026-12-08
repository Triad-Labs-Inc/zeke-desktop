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

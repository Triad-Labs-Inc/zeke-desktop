import { type DocLinkTarget, readDocLink } from "@zeke/shared/docPermalinks";

/** What a press on a link in a message does (`useOpenMessageLink.ts`). */

export const docLinkNotOpened = {
  title: "Zeke could not open that doc",
  message: "It may be in a workspace you are not in.",
} as const;

/**
 * Opens `url`: a doc's link of this app's own server in the app, never in a
 * browser, even when it cannot be opened here; any other link by `openLink`.
 */
export const openMessageLink = (
  url: string,
  serverOrigin: string,
  to: {
    readonly openDoc: (target: DocLinkTarget) => boolean;
    readonly notOpened: () => void;
    readonly openLink: (url: string) => void;
  },
): void => {
  const doc = readDocLink(url, serverOrigin);
  if (doc === undefined) {
    to.openLink(url);
  } else if (!to.openDoc(doc)) {
    to.notOpened();
  }
};

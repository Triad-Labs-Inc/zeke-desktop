import { safeLinkUrl } from "@zeke/shared/messageLinks";
import * as Linking from "expo-linking";
import * as WebBrowser from "expo-web-browser";

/**
 * Opens a link of a message: only one `safeLinkUrl` accepts (`http:`,
 * `https:` or `mailto:`, no credentials, no invisible characters), a web
 * page in the in-app browser and an address in Mail. Anything else is
 * ignored: message text is written by other people.
 */
export const openLink = (url: string) => {
  const safe = safeLinkUrl(url);
  if (safe === undefined) {
    return;
  }
  if (safe.startsWith("mailto:")) {
    void Linking.openURL(safe).catch(() => undefined);
    return;
  }
  void WebBrowser.openBrowserAsync(safe).catch(() => undefined);
};

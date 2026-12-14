import { invitePagePath } from "@zeke/shared/desktopInvites";
import { readAppLink } from "../src/lib/deepLinks.ts";
import { isShareIntentLink } from "../src/lib/shareModel.ts";
import { appConfig } from "../src/platform/appConfig.ts";

/**
 * Turns a link iOS opens the app with into a route. The session controller
 * reads the same link through `expo-linking` and takes the code from it;
 * this only picks the screen, so the code is never put in a route.
 */
export function redirectSystemPath({ path }: { readonly path: string; readonly initial: boolean }) {
  try {
    if (isShareIntentLink(path, appConfig.scheme)) {
      return "/share";
    }
    const link = readAppLink(path, appConfig);
    if (link !== undefined) {
      // The session takes the code from the link; the route never carries it.
      return link.kind === "invite"
        ? invitePagePath
        : link.kind === "slack"
          ? "/slack-settings"
          : "/sign-in";
    }
    return path.startsWith("/") ? path : "/";
  } catch {
    return "/";
  }
}

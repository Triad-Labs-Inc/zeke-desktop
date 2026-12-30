import { useCallback } from "react";
import { Alert } from "react-native";
import { docLinkNotOpened, openMessageLink } from "../lib/messageLinkOpen.ts";
import { appConfig } from "../platform/appConfig.ts";
import { openLink } from "../platform/openLink.ts";
import { useSessionActions } from "./AppSessionProvider.tsx";

/** Opens a link pressed in a message (`openMessageLink`). */
export const useOpenMessageLink = (): ((url: string) => void) => {
  const actions = useSessionActions();
  return useCallback(
    (url: string) =>
      openMessageLink(url, appConfig.serverOrigin, {
        openDoc: actions.openDocLink,
        notOpened: () => Alert.alert(docLinkNotOpened.title, docLinkNotOpened.message),
        openLink,
      }),
    [actions],
  );
};

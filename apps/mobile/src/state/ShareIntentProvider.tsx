import { useShareIntent } from "expo-share-intent";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { appConfig } from "../platform/appConfig.ts";
import { expoSharePlatform } from "../platform/shareIntentFiles.ts";
import { useAppSession, useWorkspace } from "./AppSessionProvider.tsx";
import {
  createShareController,
  type ShareController,
  type ShareSnapshot,
} from "./shareController.ts";

const ShareContext = createContext<ShareController | null>(null);

/**
 * Listens for shares handed off by the iOS Share Extension or Android
 * `ACTION_SEND` / `ACTION_SEND_MULTIPLE` intents and keeps them in a plain
 * TypeScript controller (`shareController.ts`) until the person chooses a
 * channel or cancels.
 *
 * `resetOnBackground: false` ensures a share survives a brief trip to the
 * browser when a signed-out person signs in first; explicit cancel or channel
 * delivery clears the native intent.
 */
export function ShareIntentProvider({ children }: { readonly children: ReactNode }) {
  const [controller] = useState(() => createShareController(expoSharePlatform));
  const { session } = useAppSession();
  const { workspace } = useWorkspace();
  const { hasShareIntent, shareIntent, resetShareIntent, error } = useShareIntent({
    scheme: appConfig.scheme,
    resetOnBackground: false,
  });

  const resetRef = useRef(resetShareIntent);
  useEffect(() => {
    resetRef.current = resetShareIntent;
  }, [resetShareIntent]);

  useEffect(() => {
    if (!hasShareIntent) {
      controller.noteNativeCleared();
      return;
    }
    void controller.receive(
      {
        text: shareIntent.text,
        webUrl: shareIntent.webUrl,
        title: shareIntent.meta?.title ?? null,
        files: shareIntent.files,
      },
      () => resetRef.current(true),
    );
  }, [hasShareIntent, shareIntent, controller]);

  useEffect(() => {
    if (error === null || error === "") {
      return;
    }
    controller.receiveError(error, () => resetRef.current(true));
  }, [error, controller]);

  const accountId = session.account?.id ?? null;
  const workspaceId = workspace.workspaceId;
  useEffect(() => {
    controller.syncContext(accountId, workspaceId);
  }, [controller, accountId, workspaceId]);

  useEffect(() => {
    return () => {
      controller.resetAll();
    };
  }, [controller]);

  return <ShareContext value={controller}>{children}</ShareContext>;
}

const useShareController = (): ShareController => {
  const controller = useContext(ShareContext);
  if (controller === null) {
    throw new Error("useShareState is used outside ShareIntentProvider.");
  }
  return controller;
};

/** The pending share state, re-rendered on every change, and its actions. */
export const useShareState = (): {
  readonly share: ShareSnapshot;
  readonly actions: ShareController;
} => {
  const controller = useShareController();
  const share = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { share, actions: controller };
};

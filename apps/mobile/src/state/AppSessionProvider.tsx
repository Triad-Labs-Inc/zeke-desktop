import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import {
  createSessionController,
  type SessionController,
  type SessionServices,
  type SessionSnapshot,
} from "./sessionController.ts";
import type { ChatServices } from "./chatServices.ts";
import type { WorkspaceController, WorkspaceSnapshot } from "./workspaceController.ts";

const SessionContext = createContext<SessionController | null>(null);

/**
 * Starts the session controller once and gives screens its snapshot and
 * actions. Services come in as a prop so the root layout passes the
 * phone's (`platform/services.ts`).
 */
export function AppSessionProvider({
  services,
  children,
}: {
  readonly services: SessionServices;
  readonly children: ReactNode;
}) {
  const [controller] = useState(() => createSessionController(services));
  useEffect(() => {
    void controller.start();
    return () => {
      void controller.stop();
    };
  }, [controller]);
  return <SessionContext value={controller}>{children}</SessionContext>;
}

const useController = (): SessionController => {
  const controller = useContext(SessionContext);
  if (controller === null) {
    throw new Error("useAppSession is used outside AppSessionProvider.");
  }
  return controller;
};

/** The session's snapshot, re-rendered on every change, and its actions. */
export const useAppSession = (): {
  readonly session: SessionSnapshot;
  readonly actions: SessionController;
} => {
  const controller = useController();
  const session = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { session, actions: controller };
};

/** The workspace the person is in, re-rendered on every change, and its actions. */
export const useWorkspace = (): {
  readonly workspace: WorkspaceSnapshot;
  readonly actions: WorkspaceController;
} => {
  const { workspace } = useController();
  const snapshot = useSyncExternalStore(workspace.subscribe, workspace.getSnapshot);
  return { workspace: snapshot, actions: workspace };
};

/** The services a conversation, a thread or the Threads list is made with. */
export const useChatServices = (): ChatServices => useController().chat;

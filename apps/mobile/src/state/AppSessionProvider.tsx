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
import type { DocServices } from "./docServices.ts";
import type { DocsListController, DocsListSnapshot } from "./docsListController.ts";
import type { SpacesController, SpacesSnapshot } from "./spacesController.ts";
import type { InboxController, InboxSnapshot } from "./inboxController.ts";
import type { ManagementServices } from "./managementServices.ts";
import type {
  NotificationSettingsController,
  NotificationSettingsSnapshot,
} from "./notificationSettingsController.ts";
import type { Member, Workspace, WorkspaceRole } from "../lib/wire.ts";
import type { PushController, PushSnapshot } from "./pushController.ts";
import type { DraftsSnapshot } from "./draftBook.ts";
import type { DraftsController } from "./draftsController.ts";
import type { SavedItemsController, SavedItemsSnapshot } from "./savedItemsController.ts";
import type { SlackController, SlackSnapshot } from "./slackController.ts";
import type { ThreadsController, ThreadsSnapshot } from "./threadsController.ts";
import { sendableDrafts } from "../lib/draftsModel.ts";
import {
  sidebarInputOf,
  type WorkspaceController,
  type WorkspaceSnapshot,
} from "./workspaceController.ts";
import { createPartKeeper } from "../lib/keepUnchanged.ts";
import type { WorkspaceSettingsServices } from "./workspaceSettingsController.ts";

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

/** The session's actions alone, for what every message draws: never re-rendered. */
export const useSessionActions = (): SessionController => useController();

/** The workspace the person is in, re-rendered on every change, and its actions. */
export const useWorkspace = (): {
  readonly workspace: WorkspaceSnapshot;
  readonly actions: WorkspaceController;
} => {
  const { workspace } = useController();
  const snapshot = useSyncExternalStore(workspace.subscribe, workspace.getSnapshot);
  return { workspace: snapshot, actions: workspace };
};

/**
 * The part of the workspace `select` names (`workspaceParts.ts`), re-rendered
 * only when one of its fields changes: for a screen that stays mounted under
 * others, where `useWorkspace` would draw it again on every notice.
 */
export const useWorkspacePart = <Part extends object>(
  select: (snapshot: WorkspaceSnapshot) => Part,
): Part => {
  const { workspace } = useController();
  const [keep] = useState(() => createPartKeeper<Part>());
  return useSyncExternalStore(workspace.subscribe, () => keep(select(workspace.getSnapshot())));
};

/** The workspace's actions alone, for what does not show the workspace. */
export const useWorkspaceActions = (): WorkspaceController => useController().workspace;

/**
 * The workspace's member list alone: re-renders only when the member list
 * changes, never on typing, presence, or unread ticks.
 */
export const useWorkspaceMembers = (): ReadonlyArray<Member> => {
  const { workspace } = useController();
  return useSyncExternalStore(workspace.subscribe, () => workspace.getSnapshot().members);
};

/** The id of the workspace the person is in, alone: re-renders only when it changes. */
export const useWorkspaceId = (): string | null => {
  const { workspace } = useController();
  return useSyncExternalStore(workspace.subscribe, () => workspace.getSnapshot().workspaceId);
};

/**
 * The session's entry for the workspace the person is in (its name and
 * their role), or `undefined` while the list loads. Subscribes only to the
 * selected `workspaceId`, never to typing, presence, or unread changes.
 */
export const useCurrentWorkspace = (): Workspace | undefined => {
  const controller = useController();
  const session = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const workspaceId = useWorkspaceId();
  return session.workspaces.status === "loaded"
    ? session.workspaces.workspaces.find(({ id }) => id === workspaceId)
    : undefined;
};

/** The person's role in the workspace they are in, or `null` while unknown. */
export const useWorkspaceRole = (): WorkspaceRole | null => useCurrentWorkspace()?.role ?? null;

/** The services a conversation, a thread, the Threads list or Search is made with. */
export const useChatServices = (): ChatServices => useController().chat;

/** The services Browse channels, a channel's details and Invite people are made with. */
export const useManagementServices = (): ManagementServices => useController().management;

/** The docs of the workspace the person is in: opening one, its title, renaming it. */
export const useDocServices = (): DocServices => useController().docs;

/**
 * The docs and folders of the workspace the person is in, re-rendered on
 * every change, and their actions. The session keeps one list, so the Docs
 * tab and a conversation's Docs tab share its fetch and its copy.
 */
export const useDocsList = (): {
  readonly docsList: DocsListSnapshot;
  readonly actions: DocsListController;
} => {
  const { docsList } = useController();
  const snapshot = useSyncExternalStore(docsList.subscribe, docsList.getSnapshot);
  return { docsList: snapshot, actions: docsList };
};

/** The docs list's actions alone, for a screen that reads it again without showing it. */
export const useDocsListActions = (): DocsListController => useController().docsList;

/** The workspace's Spaces and the homes opened, re-rendered on every change, and their actions. */
export const useSpaces = (): {
  readonly spaces: SpacesSnapshot;
  readonly actions: SpacesController;
} => {
  const { spaces } = useController();
  const snapshot = useSyncExternalStore(spaces.subscribe, spaces.getSnapshot);
  return { spaces: snapshot, actions: spaces };
};

/** The services Workspace settings are made with. */
export const useSettingsServices = (): WorkspaceSettingsServices => useController().settings;

/** The Inbox of the workspace the person is in, re-rendered on every change, and its actions. */
export const useInbox = (): {
  readonly inbox: InboxSnapshot;
  readonly actions: InboxController;
} => {
  const { inbox } = useController();
  const snapshot = useSyncExternalStore(inbox.subscribe, inbox.getSnapshot);
  return { inbox: snapshot, actions: inbox };
};

/**
 * The threads the person follows in the workspace they are in, re-rendered
 * on every change, and their actions. The session keeps one list, so Home's
 * Threads row and the Threads screen share its fetch and its live listener.
 */
export const useThreadsList = (): {
  readonly threads: ThreadsSnapshot;
  readonly actions: ThreadsController;
} => {
  const { threads } = useController();
  const snapshot = useSyncExternalStore(threads.subscribe, threads.getSnapshot);
  return { threads: snapshot, actions: threads };
};

/** The threads' actions alone, for a screen that reads them again without showing them. */
export const useThreadsListActions = (): ThreadsController => useController().threads;

/**
 * The person's saved messages in the workspace they are in, re-rendered on
 * every change, and their actions: the list, its number, and every save.
 * The session keeps one, so Home's button and the list share it.
 */
export const useSavedItems = (): {
  readonly saved: SavedItemsSnapshot;
  readonly actions: SavedItemsController;
} => {
  const { savedItems } = useController();
  const snapshot = useSyncExternalStore(savedItems.subscribe, savedItems.getSnapshot);
  return { saved: snapshot, actions: savedItems };
};

/** How many saved messages are in progress, alone: re-renders only when it changes (Home's button). */
export const useSavedInProgressCount = (): number => {
  const { savedItems } = useController();
  return useSyncExternalStore(savedItems.subscribe, () => savedItems.getSnapshot().inProgressCount);
};

/** The drafts of the workspace the person is in, re-rendered on every change, and their actions. */
export const useDrafts = (): {
  readonly drafts: DraftsSnapshot;
  readonly actions: DraftsController;
} => {
  const { drafts } = useController();
  const snapshot = useSyncExternalStore(drafts.subscribe, drafts.getSnapshot);
  return { drafts: snapshot, actions: drafts };
};

/**
 * How many drafts the Drafts list shows, alone: Home, under the chat being
 * written in, re-renders only when it changes.
 */
export const useDraftsCount = (): number => {
  const { drafts, workspace } = useController();
  return useSyncExternalStore(
    drafts.subscribe,
    () =>
      sendableDrafts(drafts.getSnapshot().drafts, sidebarInputOf(workspace.getSnapshot())).length,
  );
};

/** The saved items' actions alone, for a screen that saves without showing the list. */
export const useSavedItemsActions = (): SavedItemsController => useController().savedItems;

/** The account's notification settings, re-rendered on every change, and their actions. */
export const useNotificationSettings = (): {
  readonly settings: NotificationSettingsSnapshot;
  readonly actions: NotificationSettingsController;
} => {
  const { notificationSettings } = useController();
  const snapshot = useSyncExternalStore(
    notificationSettings.subscribe,
    notificationSettings.getSnapshot,
  );
  return { settings: snapshot, actions: notificationSettings };
};

/** This phone's pushes, re-rendered on every change, and their actions. */
export const usePush = (): { readonly push: PushSnapshot; readonly actions: PushController } => {
  const { push } = useController();
  const snapshot = useSyncExternalStore(push.subscribe, push.getSnapshot);
  return { push: snapshot, actions: push };
};

/**
 * Zeke Sync for the workspace the person is in, loaded while the calling
 * screen shows, re-rendered on every change, and its actions. With
 * `loadChannels: false` only the connection loads, not the Slack channels.
 */
export const useSlack = (
  options: { readonly loadChannels?: boolean } = {},
): {
  readonly slack: SlackSnapshot;
  readonly actions: SlackController;
} => {
  const { slack } = useController();
  const role = useWorkspaceRole();
  const channels = options.loadChannels !== false;
  useEffect(() => slack.open({ channels }), [slack, channels]);
  useEffect(() => {
    slack.roleChanged(role);
  }, [slack, role]);
  const snapshot = useSyncExternalStore(slack.subscribe, slack.getSnapshot);
  return { slack: snapshot, actions: slack };
};

/** Zeke Sync actions without opening or subscribing to the Slack settings store. */
export const useSlackActions = (): SlackController => useController().slack;

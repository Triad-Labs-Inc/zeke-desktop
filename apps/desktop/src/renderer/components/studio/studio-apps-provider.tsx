import { isTerminalRunStatus } from "@zeke/shared/studioState";
import type { StudioActivityItem, StudioRun, StudioScope } from "@zeke/shared";
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { connectionApprovalOf } from "../../../connectionApproval.ts";
import type { StudioThreadConnections, ThreadConnection } from "../../../studioIpc.ts";
import { forgetWantedConnectionPage, wantConnectionPage } from "../../lib/connectionsPlace.ts";
import { OpenSettingsContext } from "../../lib/openSettings.ts";
import { withHiddenShown } from "../../lib/shownText.ts";
import {
  agentsThatReadAppsOnce,
  readKeepsAsking,
  type StudioApps,
  StudioAppsContext,
  writeKeepsAsking,
} from "../../lib/studioApps.ts";
import { draftKeyOf, studioStore, useStudioStore } from "../../lib/studioStore.ts";
import type { StudioStoreState } from "../../lib/studioStoreTypes.ts";
import { studioMessageBox } from "../../lib/studioThreadStart.ts";
import { type ConnectionsController, ConnectionsContext } from "../../lib/useConnections.ts";
import { LateRefusalContext } from "../../lib/useLateRefusal.ts";
import type { ConnectSubject } from "../connections/connect-dialog.tsx";

const ConnectDialog = lazy(() =>
  import("../connections/connect-dialog.tsx").then((module) => ({ default: module.ConnectDialog })),
);

const cantRead = "Zeke couldn’t read your apps.";
const cantSave = "Zeke couldn’t save this. Try again.";
const noChoices: Readonly<Record<string, boolean>> = {};
const noneAllowed: ReadonlyMap<string, boolean> = new Map();
const noneBusy: ReadonlySet<string> = new Set();

const pageOf = (s: StudioStoreState) =>
  s.selectedChatId === null ? undefined : s.chatPages[s.selectedChatId];
/** Not one that still waits for its turn: it reads the thread's apps once it starts. */
const runAtWorkIn = (s: StudioStoreState, chatId: string | null) =>
  chatId === null
    ? undefined
    : s.chatPages[chatId]?.runs.find(
        ({ status }) => status !== "queued" && !isTerminalRunStatus(status),
      );
const placeOf = (s: StudioStoreState) =>
  pageOf(s)?.chat ?? s.chats.find(({ chat }) => chat.chatId === s.selectedChatId)?.chat;

/** A step that called an app has the tool's name alone as its title, as `linear_create_issue`. */
const appToolName = /^[a-z0-9_]+_[\w-]+$/;
const finishedAppSteps = (steps: ReadonlyArray<StudioActivityItem> | undefined) =>
  steps?.filter(({ status, title }) => status !== "running" && appToolName.test(title)).length ?? 0;

/** Whether a run came, went, ended or began again. */
const haveRunsMoved = (now: ReadonlyArray<StudioRun>, before: ReadonlyArray<StudioRun>) =>
  now !== before &&
  (now.length !== before.length ||
    now.some((run, index) => {
      const was = before[index];
      return (
        run !== was &&
        (run.runId !== was?.runId ||
          isTerminalRunStatus(run.status) !== isTerminalRunStatus(was.status))
      );
    }));

/**
 * Whether what was read of the open thread's apps may be old: it moved, or an agent did something
 * with an app, which ends in its step, its question or its run. Runs on every change of the store,
 * so what an agent does without apps must cost next to nothing, and ask main for nothing.
 */
const hasAppNews = (now: StudioStoreState, before: StudioStoreState) => {
  // Another thread is read as it opens, and a new one has nothing to tell yet.
  if (now.selectedChatId === null || now.selectedChatId !== before.selectedChatId) return false;
  const [page, pageBefore] = [pageOf(now), pageOf(before)];
  const [place, placeBefore] = [placeOf(now), placeOf(before)];
  if (
    place?.projectId !== placeBefore?.projectId ||
    place?.parentChatId !== placeBefore?.parentChatId
  ) {
    return true;
  }
  if (page === pageBefore) return false;
  if (page === undefined || pageBefore === undefined) {
    return (page ?? pageBefore)?.runs.length !== 0;
  }
  if (haveRunsMoved(page.runs, pageBefore.runs)) return true;
  if (
    page.approvals !== pageBefore.approvals &&
    page.approvals.some(
      (each, index) =>
        each !== pageBefore.approvals[index] &&
        connectionApprovalOf(each.technicalDetails) !== null,
    )
  ) {
    return true;
  }
  return (
    page.activities !== pageBefore.activities &&
    page.runs.some(({ runId, status }) => {
      const [steps, stepsBefore] = [page.activities[runId], pageBefore.activities[runId]];
      return (
        steps !== stepsBefore &&
        !isTerminalRunStatus(status) &&
        finishedAppSteps(steps) !== finishedAppSteps(stepsBefore)
      );
    })
  );
};

/** What was last read, and for which thread: another thread's apps never show. */
interface Read {
  readonly key: string;
  readonly thread: StudioThreadConnections | undefined;
  /** Why it could not be read the last time. */
  readonly error: string | null;
  /** Why something the person did was not done, which a read in the background leaves standing. */
  readonly notDone: string | null;
}

/** An unlisted app's name is its server's own, and shows in the cards, the picker and their labels. */
const withNamesShown = (thread: StudioThreadConnections): StudioThreadConnections => ({
  ...thread,
  connections: thread.connections.map((app) => ({ ...app, name: withHiddenShown(app.name) })),
  activity: thread.activity.map((entry) => ({ ...entry, appName: withHiddenShown(entry.appName) })),
});

/** What is under way for the open thread. Each opening has its own, so nothing old counts. */
interface Visit {
  readonly key: string;
  /** Goes up with each read and save: only the newest one's answer shows. */
  latest: number;
  /** While something is saved nothing is read, and it is read once after. */
  saving: number;
  /** The newest thing the person did with each app, which alone may say that it failed. */
  readonly actions: Map<string, symbol>;
}

/**
 * Gives Studio what it shows of the person's apps. While connections are off, or outside the app
 * shell, there is nothing to give, and nothing of it runs. `children` stay as they are when that
 * turns out, so they must not depend on it for their place.
 */
export function StudioAppsProvider({ children }: { readonly children: ReactNode }) {
  const connections = useContext(ConnectionsContext);
  const [apps, setApps] = useState<StudioApps | null>(null);
  return (
    <StudioAppsContext value={apps}>
      {children}
      {connections?.status === "on" ? (
        <OpenThreadApps connections={connections} show={setApps} />
      ) : null}
    </StudioAppsContext>
  );
}

/**
 * Keeps them for the open thread. Read from main when the thread opens, when a connection changes,
 * and as the agent works with an app; main answers from this computer.
 */
function OpenThreadApps({
  connections,
  show: give,
}: {
  readonly connections: ConnectionsController;
  readonly show: (apps: StudioApps | null) => void;
}) {
  const openSettingsAt = useContext(OpenSettingsContext);
  const lateRefusal = useContext(LateRefusalContext);
  const scope = useStudioStore((s) => s.scope);
  const chatId = useStudioStore((s) => s.selectedChatId);
  const newChatProjectId = useStudioStore((s) => s.newChatProjectId);
  const project = useStudioStore((s) => {
    const projectId =
      s.selectedChatId === null
        ? s.newChatProjectId
        : (pageOf(s)?.chat.projectId ??
          s.chats.find(({ chat }) => chat.chatId === s.selectedChatId)?.chat.projectId);
    return s.projects.find((each) => each.projectId === projectId);
  });
  const draftKey = draftKeyOf(chatId, newChatProjectId);
  const choices = useStudioStore((s) => s.appChoicesByDraft[draftKey] ?? noChoices);
  const chooseForDraft = useStudioStore((s) => s.actions.chooseAppForDraft);
  const saveChoice = useStudioStore((s) => s.actions.saveAppChoice);
  const runAtWork = useStudioStore((s) => runAtWorkIn(s, chatId));

  const projectId = chatId === null ? newChatProjectId : null;
  const key = `${scope?.accountId} ${scope?.workspaceId} ${draftKey}`;
  const [read, setRead] = useState<Read>({ key, thread: undefined, error: null, notDone: null });
  const shown = read.key === key ? read : undefined;
  const visit = useRef<Visit | null>(null);
  const [turnedOn, setTurnedOn] = useState<Readonly<Record<string, string>>>({});
  const [subject, setSubject] = useState<ConnectSubject | null>(null);
  // It stays once it was opened, as closing is what gives the focus back.
  const [hasSignedIn, setHasSignedIn] = useState(false);
  const fallbackFocus = useRef<HTMLElement | null>(null);
  const [allowedForThread, setAllowedForThread] = useState(noneAllowed);
  const [asking, setAsking] = useState<{ scope: StudioScope; keepsAsking: boolean } | null>(null);

  /** Sets what is shown of the thread, unless another one is open by now. */
  const show = useCallback(
    (next: Partial<Omit<Read, "key">>) => {
      if (visit.current?.key !== key) return;
      setRead((before) => ({
        ...(before.key === key ? before : { thread: undefined, error: null, notDone: null }),
        ...next,
        key,
      }));
    },
    [key],
  );
  /** Begins something the person does with an app. The answer is for when it fails. */
  const begin = useCallback(
    (connectionId: string) => {
      const actions = visit.current?.actions;
      const action = Symbol(connectionId);
      actions?.set(connectionId, action);
      show({ notDone: null });
      return (message: string) => {
        if (visit.current?.actions === actions && actions?.get(connectionId) === action) {
          show({ notDone: message });
        }
      };
    },
    [show],
  );
  const { overview, reload: reloadConnections } = connections;
  const hasOverview = overview !== undefined;
  const readThread = useCallback(async () => {
    const mine = visit.current;
    if (scope === null || mine?.key !== key || mine.saving > 0) return;
    const turn = ++mine.latest;
    const answer = await window.zeke
      .getStudioThreadConnections({ chatId, projectId, expectedScope: scope })
      .catch(() => ({ ok: false as const, message: cantRead }));
    if (visit.current !== mine || mine.latest !== turn) return;
    show(
      answer.ok ? { thread: withNamesShown(answer.data), error: null } : { error: answer.message },
    );
  }, [show, key, scope, chatId, projectId]);
  /** The thread's apps are read once the connections are, which may have failed. */
  const reload = useCallback(() => {
    show({ notDone: null });
    return hasOverview ? readThread() : reloadConnections();
  }, [show, hasOverview, readThread, reloadConnections]);
  useEffect(() => {
    visit.current = { key, latest: 0, saving: 0, actions: new Map() };
    return () => {
      visit.current = null;
    };
  }, [key]);
  useEffect(() => {
    if (overview === undefined) return undefined;
    void readThread();
    return studioStore.subscribe((now, before) => {
      if (hasAppNews(now, before)) void readThread();
    });
  }, [readThread, overview]);

  const choose = useCallback(
    async (connectionId: string, wantsOn: boolean) => {
      if (scope === null) return;
      if (chatId === null) {
        begin(connectionId);
        chooseForDraft(draftKey, connectionId, wantsOn);
        return;
      }
      const mine = visit.current;
      if (mine === null) return;
      const fail = begin(connectionId);
      const turn = ++mine.latest;
      mine.saving += 1;
      const answer = await saveChoice({
        chatId,
        connectionId,
        isOn: wantsOn,
        expectedScope: scope,
      });
      mine.saving -= 1;
      if (answer.ok) {
        if (answer.data !== null && visit.current === mine && mine.latest === turn) {
          show({ thread: withNamesShown(answer.data), error: null });
        }
        // Another one may have started while this was saved.
        const atWork = runAtWorkIn(studioStore.getState(), chatId);
        if (atWork !== undefined && agentsThatReadAppsOnce.has(atWork.target.provider)) {
          setTurnedOn((before) => ({
            ...before,
            [`${chatId} ${connectionId}`]: wantsOn ? atWork.runId : "",
          }));
        }
      } else {
        fail(answer.message);
      }
      if (mine.saving === 0) await readThread();
    },
    [scope, chatId, chooseForDraft, saveChoice, draftKey, begin, show, readThread],
  );

  /** Kept here, as the picker may close and open again while main is still at work. */
  const underWay = useRef(new Set<string>());
  const [busyApps, setBusyApps] = useState(noneBusy);
  const oneAtATime = useCallback(async (connectionId: string, work: () => Promise<void>) => {
    if (underWay.current.has(connectionId)) return;
    underWay.current.add(connectionId);
    setBusyApps(new Set(underWay.current));
    try {
      await work();
    } finally {
      underWay.current.delete(connectionId);
      setBusyApps(new Set(underWay.current));
    }
  }, []);
  const activeProjectId = project?.projectId;
  const addHere = useCallback(
    ({ connectionId, isOutsideWorkspace }: ThreadConnection) =>
      oneAtATime(connectionId, async () => {
        if (scope === null) return;
        const { accountId, workspaceId } = scope;
        const fail = begin(connectionId);
        try {
          if (isOutsideWorkspace) {
            const found = await window.zeke.readConnection(accountId, workspaceId, connectionId);
            const saved =
              found.status === "done"
                ? await window.zeke.setConnectionWorkspaces(accountId, workspaceId, connectionId, [
                    ...new Set([...found.value.workspaceIds, workspaceId]),
                  ])
                : found;
            if (saved.status !== "done") {
              fail(saved.status === "error" ? saved.message : cantSave);
              return;
            }
            await reloadConnections();
          } else if (activeProjectId !== undefined) {
            const added = await window.zeke.addStudioConnectionToProject({
              projectId: activeProjectId,
              connectionId,
              expectedScope: scope,
            });
            if (!added.ok) {
              fail(added.message);
              return;
            }
          }
          await readThread();
        } catch {
          fail(cantSave);
        }
      }),
    [scope, activeProjectId, oneAtATime, begin, readThread, reloadConnections],
  );
  const tryAgain = useCallback(
    (connectionId: string) =>
      oneAtATime(connectionId, async () => {
        if (scope === null) return;
        const fail = begin(connectionId);
        const answer = await window.zeke
          .tryConnectionAgain(scope.accountId, scope.workspaceId, connectionId)
          .catch(() => undefined);
        if (answer?.status !== "done") {
          fail(answer?.status === "error" ? answer.message : cantRead);
          return;
        }
        await reloadConnections();
        await readThread();
      }),
    [scope, oneAtATime, begin, readThread, reloadConnections],
  );

  const keepsAsking =
    scope !== null &&
    (asking?.scope.accountId === scope.accountId && asking.scope.workspaceId === scope.workspaceId
      ? asking.keepsAsking
      : readKeepsAsking(scope));

  const signIn = useCallback(
    ({ connectionId, name, appId }: ThreadConnection, opener: HTMLElement) => {
      // Signed in again, the words that offered it are gone, and their button with them.
      fallbackFocus.current = studioMessageBox();
      setHasSignedIn(true);
      setSubject({ name, appId, canLimitToReading: false, connectionId, opener });
    },
    [],
  );
  const value = useMemo((): StudioApps | null => {
    if (scope === null) return null;
    const thread = shown?.thread;
    return {
      scope,
      overview,
      thread:
        thread === undefined || choices === noChoices
          ? thread
          : {
              ...thread,
              connections: thread.connections.map((app) => ({
                ...app,
                isOn: !app.isOffAbove && (choices[app.connectionId] ?? app.isOn),
              })),
            },
      error: overview === undefined ? connections.error : (shown?.notDone ?? shown?.error ?? null),
      project: project ?? null,
      waitsForNextMessage: (connectionId) =>
        runAtWork !== undefined && turnedOn[`${chatId} ${connectionId}`] === runAtWork.runId
          ? runAtWork.target.provider
          : null,
      reload,
      choose,
      addHere,
      tryAgain,
      isBusy: (connectionId) => busyApps.has(connectionId),
      signIn,
      openSettings: (connectionId, returnTo) => {
        if (connectionId === null) forgetWantedConnectionPage();
        else wantConnectionPage(scope, connectionId);
        openSettingsAt?.("connections", undefined, returnTo);
      },
      keepsAsking,
      setKeepsAsking: (next) => {
        writeKeepsAsking(scope, next);
        setAsking({ scope, keepsAsking: next });
      },
      allowedForThread,
      noteAllowedForThread: (approvalId, isSaved) =>
        setAllowedForThread((before) => new Map(before).set(approvalId, isSaved)),
    };
  }, [
    scope,
    shown,
    overview,
    connections.error,
    choices,
    project,
    runAtWork,
    turnedOn,
    chatId,
    reload,
    choose,
    addHere,
    tryAgain,
    busyApps,
    signIn,
    openSettingsAt,
    keepsAsking,
    allowedForThread,
  ]);

  // Before the screen is painted, so no other thread's apps ever show.
  useLayoutEffect(() => give(value), [give, value]);
  useLayoutEffect(() => () => give(null), [give]);

  const onConnected = useCallback(() => void reloadConnections(), [reloadConnections]);
  return scope === null || !hasSignedIn ? null : (
    <Suspense fallback={null}>
      <ConnectDialog
        subject={subject}
        scope={scope}
        fallbackFocus={fallbackFocus}
        onConnected={onConnected}
        onRefusedLate={(app, message) => lateRefusal?.say(app, message)}
        onClose={() => {
          setSubject(null);
          onConnected();
        }}
      />
    </Suspense>
  );
}

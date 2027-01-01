import {
  type ConnectionCallDecision,
  type ConnectionCallFacts,
  type ConnectionCatalog,
  type ConnectionRefusalReason,
  connectionRuleOf,
  type ConnectionToolResponse,
  decideConnectionCall,
  isConnectionInProject,
  isConnectionOnInThread,
  isTerminalRunStatus,
  permissionModeRank,
  type StudioChat,
  type StudioPermissionMode,
  type StudioProvider,
  type StudioScope,
} from "@zeke/shared";
import { Data, Effect } from "effect";
import { createHash } from "node:crypto";
import type { ConnectionApprovalDetails, ConnectionQuestionEnd } from "../../connectionApproval.ts";
import type { StudioStoreService } from "../studio/store/StudioStore.ts";
import type {
  ConnectedApp,
  ConnectionDirectoryPort,
  ToolListUse,
  UpstreamPort,
} from "./connectionPorts.ts";
import {
  listConnectionTools,
  nameConnectionTools,
  type OfferedTool,
  type ReviewedTool,
  toolStateOf,
} from "./connectionTools.ts";

/**
 * Whether a run may make a call now. Nothing is remembered from one check to the next, so a
 * change counts for the very next call, and for one that was just waiting for a yes.
 */

export type ConnectionRefusal = Extract<ConnectionToolResponse, { readonly ok: false }>;

export const refuse = (error: ConnectionRefusal["error"], message: string): ConnectionRefusal => ({
  ok: false,
  error,
  message,
});

/** The run a call is from, by main's own record of it. */
export interface CheckedRun {
  readonly scope: StudioScope;
  readonly chatId: string;
  readonly runId: string;
  /** It was started to read only. */
  readonly isReadOnly: boolean;
  readonly isActive: () => boolean;
}

export interface CalledTool {
  readonly app: ConnectedApp;
  readonly tool: ReviewedTool;
  readonly provider: StudioProvider;
}

export type CheckedCall =
  | (CalledTool & {
      readonly kind: "cleared";
      readonly projectId: string | null;
      readonly decision: Exclude<ConnectionCallDecision, { readonly kind: "refuse" }>;
    })
  | {
      readonly kind: "refused";
      readonly refusal: ConnectionRefusal;
      /** Missing when it never got as far as a tool the run may know of. */
      readonly called?: CalledTool;
    };

/** What the app answered was old by then, so nothing is known yet. */
interface CheckAgain {
  readonly kind: "again";
  readonly called: CalledTool;
}

export interface ConnectionChecksDeps {
  readonly store: Pick<StudioStoreService, "getChat" | "getRun">;
  readonly directory: ConnectionDirectoryPort;
  readonly upstream: Pick<UpstreamPort, "listTools">;
  readonly isScopeOpen: (scope: StudioScope) => boolean;
  /** An expired session leaves the connections as they are, but nothing may use them. */
  readonly isSignedIn: (accountId: string) => Effect.Effect<boolean>;
  readonly listTimeoutMillis?: number;
  readonly portTimeoutMillis?: number;
}

/**
 * Whether both are the same tool, reading as it did, of the same connection and the same sign-in:
 * what was found or allowed for one counts for no other, which may act in another account.
 */
export const isSameTool = (one: CalledTool, other: CalledTool): boolean =>
  one.app.signInId !== null &&
  one.app.connectionId === other.app.connectionId &&
  one.app.signInId === other.app.signInId &&
  one.tool.name === other.tool.name &&
  one.tool.fingerprint === other.tool.fingerprint;

/** What "Allow for this thread" is kept under, so that it ends with the sign-in it was given for. */
export const allowanceOf = ({ app, tool }: Pick<CalledTool, "app" | "tool">): string =>
  createHash("sha256")
    .update(JSON.stringify([app.signInId, tool.fingerprint]))
    .digest("hex");

export const runIsOver = refuse("not_found", "This run is no longer active. Nothing was done.");
const cantCheck: CheckedCall = {
  kind: "refused",
  refusal: refuse(
    "unavailable",
    "Zeke couldn't check whether this is allowed, so nothing was done.",
  ),
};
const unknownTool = refuse(
  "not_found",
  "There is no such tool. Its app may have been disconnected or switched off. Nothing was done.",
);

const defaultListTimeoutMillis = 20_000;
/** For what this computer keeps itself, which can hang too, as on a keychain's question. */
const defaultPortTimeoutMillis = 5_000;

class AppUnreachable extends Data.TaggedError("AppUnreachable") {}

const reasonIn = (name: string): Readonly<Record<ConnectionRefusalReason, string>> => ({
  thread_only_reads: "This thread may only read, so it can't use connected apps.",
  tool_needs_review: `${name} changed this tool, and the person hasn't looked at it yet. Nothing was done.`,
  blocked_by_person: `The person blocked this tool in ${name}. Nothing was done.`,
});

const reviewedToolsOf = (app: ConnectedApp): ReadonlyArray<ReviewedTool> => {
  const accepted = new Map(Object.entries(app.acceptedTools));
  return app.catalog.flatMap(({ name, title, group }) => {
    const fingerprint = accepted.get(name);
    return fingerprint === undefined ? [] : [{ name, title, group, fingerprint }];
  });
};

const namesOf = (apps: ReadonlyArray<ConnectedApp>, onClash?: (agentName: string) => void) =>
  nameConnectionTools(
    apps.map((app) => ({ ...app, tools: reviewedToolsOf(app) })),
    onClash,
  );

/** Without a sign-in to name, a call could reach any account, whatever the app is said to be. */
export const statusOf = ({ status, signInId }: ConnectedApp) =>
  status === "ready" && signInId === null ? "signed_out" : status;

/** All that a thread may not go beyond. */
interface ThreadLimits {
  readonly isReadOnly: boolean;
  /** The narrowest mode of the threads from which agents started it. */
  readonly widestMode: StudioPermissionMode;
  /** Every thread above it, and the ones whose agents started it or one of those. */
  readonly above: ReadonlyArray<string>;
  /** An agent started it from a thread that is gone, so nobody can say what that one had. */
  readonly isStarterGone: boolean;
}

/** Where a run stands: its thread, and all it may not go beyond. */
interface Standing extends Omit<ThreadLimits, "widestMode"> {
  readonly chat: StudioChat;
  readonly provider: StudioProvider;
  readonly permissionMode: StudioPermissionMode;
}

/** An app of the account, as it stands in one thread. */
export interface AppInThread {
  readonly app: ConnectedApp;
  readonly isOn: boolean;
  readonly isOffAbove: boolean;
  readonly isOutsideWorkspace: boolean;
  readonly isOutsideProject: boolean;
  readonly toolCount: number;
}

const newThreadLimits: ThreadLimits = {
  isReadOnly: false,
  widestMode: "full_access",
  above: [],
  isStarterGone: false,
};

export const makeConnectionChecks = (deps: ConnectionChecksDeps) => {
  const { store, directory } = deps;
  const inTime = <A, E>(work: Effect.Effect<A, E>) =>
    Effect.timeout(work, deps.portTimeoutMillis ?? defaultPortTimeoutMillis);

  /**
   * An agent must not get more by starting a thread than it has itself, so the narrowest mode
   * counts of all threads from which agents started this one. This is also what keeps a run
   * without its own setup (`runsWithoutOwnSetup`) from doing more here than its starter may.
   */
  const limitsOf = (scope: StudioScope, chat: StudioChat) =>
    Effect.gen(function* () {
      let isReadOnly = chat.access === "read_only";
      let widestMode: StudioPermissionMode = "full_access";
      let isStarterGone = false;
      const narrowTo = (mode: StudioPermissionMode) => {
        if (permissionModeRank[mode] < permissionModeRank[widestMode]) widestMode = mode;
      };
      const above = new Set<string>();
      const seen = new Set<string>();
      const open: Array<{ readonly chat: StudioChat; readonly isByAgents: boolean }> = [
        { chat, isByAgents: true },
      ];
      for (let next = open.pop(); next !== undefined; next = open.pop()) {
        const isByAgent = next.chat.createdBy === "agent";
        const isByAgents = next.isByAgents && isByAgent;
        const starter =
          next.chat.spawnedByRunId === null
            ? undefined
            : yield* store.getRun(scope, next.chat.spawnedByRunId);
        const ids = new Set(
          [next.chat.parentChatId, starter?.chatId ?? null].filter((id) => id !== null),
        );
        // It may be under another thread by now, which says nothing about the one it came from.
        if (isByAgent && starter === undefined) {
          isStarterGone = true;
          if (isByAgents) narrowTo("supervised");
        }
        for (const id of ids) {
          const key = `${id} ${isByAgents}`;
          if (id === chat.chatId || seen.has(key)) continue;
          seen.add(key);
          const thread = yield* store.getChat(scope, id);
          if (thread === undefined || thread.deletedAt !== null) {
            isStarterGone = true;
            if (isByAgents) narrowTo("supervised");
            continue;
          }
          above.add(id);
          if (isByAgents) {
            isReadOnly ||= thread.access === "read_only";
            narrowTo(thread.lastTarget?.options.permissionMode ?? "supervised");
          }
          open.push({ chat: thread, isByAgents });
        }
      }
      const limits: ThreadLimits = {
        isReadOnly,
        widestMode,
        above: Array.from(above),
        isStarterGone,
      };
      return limits;
    });

  const standingOf = (caller: CheckedRun) =>
    Effect.gen(function* () {
      const { scope } = caller;
      const run = yield* store.getRun(scope, caller.runId);
      const chat = yield* store.getChat(scope, caller.chatId);
      if (
        run === undefined ||
        run.chatId !== caller.chatId ||
        run.status === "cancelling" ||
        isTerminalRunStatus(run.status) ||
        chat === undefined ||
        chat.deletedAt !== null
      ) {
        return null;
      }
      const limits = yield* limitsOf(scope, chat);
      const ownMode = run.target.options.permissionMode;
      const standing: Standing = {
        chat,
        provider: run.target.provider,
        isReadOnly: caller.isReadOnly || limits.isReadOnly,
        permissionMode:
          permissionModeRank[limits.widestMode] < permissionModeRank[ownMode]
            ? limits.widestMode
            : ownMode,
        above: limits.above,
        isStarterGone: limits.isStarterGone,
      };
      return standing;
    });

  const isLive = (caller: CheckedRun) =>
    Effect.suspend(() =>
      deps.isScopeOpen(caller.scope) && caller.isActive()
        ? deps.isSignedIn(caller.scope.accountId)
        : Effect.succeed(false),
    );

  /** The account's connections that this workspace was given. */
  const appsOf = ({ accountId, workspaceId }: StudioScope, projectId: string | null) =>
    directory
      .list(accountId, { workspaceId, projectId })
      .pipe(Effect.map((apps) => apps.filter((app) => app.workspaceIds.includes(workspaceId))));

  const choicesIn = (scope: StudioScope, chatId: string) =>
    directory
      .listConnectionChoices(scope, chatId)
      .pipe(
        Effect.map((choices) => new Map(choices.map((each) => [each.connectionId, each.isOn]))),
      );

  /** Whether an app is on in a thread; without `chatId`, in one that is yet to start. */
  const makeOnInThread = (
    scope: StudioScope,
    chatId: string | null,
    { above, isStarterGone }: Pick<ThreadLimits, "above" | "isStarterGone">,
  ) =>
    Effect.gen(function* () {
      const own = chatId === null ? new Map<string, boolean>() : yield* choicesIn(scope, chatId);
      const choicesAbove = yield* Effect.forEach(above, (id) => choicesIn(scope, id));
      return ({ connectionId, isOnInNewThreads }: ConnectedApp) => {
        const choice = own.get(connectionId);
        const isOnInThreadsAbove = choicesAbove.every(
          (choices) => choices.get(connectionId) ?? isOnInNewThreads,
        );
        return {
          isOffAbove: !isOnInThreadsAbove,
          isOn:
            (!isStarterGone || choice === true) &&
            isConnectionOnInThread({ choice, isOnInNewThreads, isOnInThreadsAbove }),
        };
      };
    });

  const isInProject = (scope: StudioScope, projectId: string | null, app: ConnectedApp) =>
    directory
      .getConnectionProjects(scope, app.connectionId)
      .pipe(Effect.map((projectIds) => isConnectionInProject(projectIds, projectId)));

  /** Everything that this computer knows by itself, so it never waits for an app. */
  const checkKnown = (caller: CheckedRun, agentToolName: string) =>
    Effect.gen(function* () {
      const { scope } = caller;
      const no = (refusal: ConnectionRefusal, called?: CalledTool) => ({
        kind: "refused" as const,
        refusal,
        ...(called === undefined ? {} : { called }),
      });
      if (!(yield* isLive(caller))) return no(runIsOver);
      const standing = yield* standingOf(caller);
      if (standing === null) return no(runIsOver);
      const named = namesOf(yield* appsOf(scope, standing.chat.projectId)).get(agentToolName);
      if (named === undefined) return no(unknownTool);
      const { connection: app, tool } = named;
      const called: CalledTool = { app, tool, provider: standing.provider };
      if (!(yield* isInProject(scope, standing.chat.projectId, app))) {
        return no(
          refuse("not_allowed", `${app.name} isn't used in this project. Nothing was done.`),
          called,
        );
      }
      if (!(yield* makeOnInThread(scope, caller.chatId, standing))(app).isOn) {
        return no(
          refuse("not_allowed", `${app.name} is off in this thread. Nothing was done.`),
          called,
        );
      }
      const status = statusOf(app);
      if (status !== "ready") {
        const refusal =
          status === "signed_out"
            ? refuse("signed_out", `${app.name} is signed out. The person can sign in in Settings.`)
            : status === "needs_trust"
              ? refuse("not_allowed", `The person hasn't allowed ${app.name} to start yet.`)
              : refuse("unavailable", `${app.name} can't be reached right now. Nothing was done.`);
        return no(refusal, called);
      }
      const catalogEntry = app.catalog.find(({ name }) => name === tool.name);
      const catalogMatches =
        catalogEntry === undefined || catalogEntry.fingerprint === tool.fingerprint;
      const allowances = yield* directory.listConnectionAllowances(scope, caller.chatId);
      const baseFacts = {
        permissionMode: standing.permissionMode,
        isReadOnlyThread: standing.isReadOnly,
        stillAsksInFullAccess: app.stillAsksInFullAccess,
        fullAccessMayUseApps: yield* directory.fullAccessMayUseApps(scope),
        isAllowedInThread: allowances.some(
          (each) =>
            each.connectionId === app.connectionId &&
            each.toolName === tool.name &&
            each.fingerprint === allowanceOf(called),
        ),
      };
      const decide = (
        toolState: ConnectionCallFacts["toolState"],
        offered?: OfferedTool,
      ): CheckedCall => {
        const effectiveTool = offered === undefined ? tool : { ...tool, group: offered.group };
        const effectiveCalled = offered === undefined ? called : { ...called, tool: effectiveTool };
        const decision = decideConnectionCall({
          ...baseFacts,
          rule: connectionRuleOf(app.rules, effectiveTool),
          group: effectiveTool.group,
          toolState,
        });
        return decision.kind === "refuse"
          ? no(refuse("not_allowed", reasonIn(app.name)[decision.reason]), effectiveCalled)
          : {
              kind: "cleared",
              ...effectiveCalled,
              decision,
              projectId: standing.chat.projectId,
            };
      };
      return { kind: "known" as const, called, decide, standing, catalogMatches };
    }).pipe(inTime);

  const listTools = (
    caller: CheckedRun,
    standing: Standing,
    { connectionId }: ConnectedApp,
    use: ToolListUse,
  ) =>
    Effect.tryPromise({
      try: (signal) =>
        deps.upstream.listTools(
          {
            accountId: caller.scope.accountId,
            connectionId,
            from: {
              workspaceId: caller.scope.workspaceId,
              projectId: standing.chat.projectId,
              runId: caller.runId,
              isReadOnly: standing.isReadOnly,
              isActive: caller.isActive,
            },
          },
          signal,
          use,
        ),
      catch: () => new AppUnreachable(),
    }).pipe(
      Effect.timeoutOrElse({
        duration: deps.listTimeoutMillis ?? defaultListTimeoutMillis,
        orElse: () => Effect.fail(new AppUnreachable()),
      }),
    );

  /** Every app of the account as it stands in a thread; without `chat`, in one yet to start. */
  const inThread = (
    scope: StudioScope,
    chat: StudioChat | null,
    projectId: string | null = chat?.projectId ?? null,
  ) =>
    Effect.gen(function* () {
      const limits = chat === null ? newThreadLimits : yield* limitsOf(scope, chat);
      const onInThread = yield* makeOnInThread(scope, chat?.chatId ?? null, limits);
      const place = { workspaceId: scope.workspaceId, projectId };
      const apps = yield* Effect.forEach(yield* directory.list(scope.accountId, place), (app) =>
        isInProject(scope, projectId, app).pipe(
          Effect.map((isUsedInProject): AppInThread => ({
            app,
            ...onInThread(app),
            isOutsideWorkspace: !app.workspaceIds.includes(scope.workspaceId),
            isOutsideProject: !isUsedInProject,
            toolCount: reviewedToolsOf(app).filter(
              (tool) => connectionRuleOf(app.rules, tool) !== "block",
            ).length,
          })),
        ),
      );
      return { isReadOnly: limits.isReadOnly, apps };
    }).pipe(inTime);

  return {
    /** Ends what a port was asked for when it takes too long, in an uninterruptible region too. */
    inTime,

    inThread,

    /** Why a question can't be answered any more, by how things are at this moment. */
    whyClosed: (
      scope: StudioScope,
      chatId: string,
      asked: Pick<ConnectionApprovalDetails, "connection" | "tool">,
    ): Effect.Effect<ConnectionQuestionEnd | null> =>
      Effect.gen(function* () {
        const chat = yield* store.getChat(scope, chatId);
        // Without Zeke's own session every question closes, and no app is the reason.
        if (chat === undefined || !(yield* deps.isSignedIn(scope.accountId))) return null;
        const { isReadOnly, apps } = yield* inThread(scope, chat);
        const found = apps.find(({ app }) => app.connectionId === asked.connection.id);
        if (found === undefined) return "disconnected";
        const { app } = found;
        if (found.isOutsideWorkspace || found.isOutsideProject) return "not_used_here";
        if (!found.isOn) return "off_in_thread";
        const status = statusOf(app);
        if (status === "signed_out") return "signed_out";
        if (status !== "ready") return "unavailable";
        const catalogEntry = app.catalog.find(({ name }) => name === asked.tool.name);
        const tool = reviewedToolsOf(app).find(({ name }) => name === asked.tool.name);
        if (
          tool?.fingerprint !== asked.tool.fingerprint ||
          (catalogEntry !== undefined && catalogEntry.fingerprint !== asked.tool.fingerprint)
        ) {
          return "tool_changed";
        }
        if (connectionRuleOf(app.rules, tool) === "block") return "blocked";
        return isReadOnly ? "only_reads" : "stopped_waiting";
      }).pipe(
        inTime,
        Effect.orElseSucceed(() => null),
      ),

    /** Every check but whether the app still offers the tool as it was: for a change meanwhile. */
    recheck: (caller: CheckedRun, agentToolName: string): Effect.Effect<CheckedCall> =>
      checkKnown(caller, agentToolName).pipe(
        Effect.map((known) =>
          known.kind === "known" ? known.decide(known.catalogMatches ? "known" : "changed") : known,
        ),
        Effect.orElseSucceed(() => cantCheck),
      ),

    /** `since` is when the call began: no list of tools from before lets it through. */
    check: (
      caller: CheckedRun,
      agentToolName: string,
      since: number,
    ): Effect.Effect<CheckedCall | CheckAgain> =>
      Effect.gen(function* () {
        const known = yield* checkKnown(caller, agentToolName);
        if (known.kind !== "known") return known;
        // Before the app is asked for anything. If the saved catalog holds a different version
        // (e.g. another project's local catalog or a stale remote catalog), wait for the live list.
        const before =
          known.catalogMatches || known.standing.isReadOnly ? known.decide("known") : undefined;
        if (before?.kind === "refused") return before;
        const { app, tool } = known.called;
        const live = yield* listTools(caller, known.standing, app, { since }).pipe(
          Effect.map((offered) => {
            if (offered === null) return { kind: "old" } as const;
            const match = offered.find(({ name }) => name === tool.name);
            return match === undefined
              ? ({ kind: "gone" } as const)
              : ({ kind: "offered", tool: match, state: toolStateOf(match, tool) } as const);
          }),
          Effect.orElseSucceed(() => ({ kind: "unreachable" }) as const),
        );
        if (live.kind === "old") return { kind: "again" as const, called: known.called };
        if (live.kind === "unreachable") {
          // The app may have ended the sign-in just now, which is another thing to be told.
          const now = yield* checkKnown(caller, agentToolName);
          if (now.kind !== "known") return now;
          if (now.catalogMatches) {
            const after = now.decide("known");
            if (after.kind === "refused") return after;
          }
        }
        if (live.kind === "offered" && live.state === "changed") {
          // Which version counts here shows only when its project has listed.
          const now = yield* checkKnown(caller, agentToolName);
          if (now.kind === "known" && now.called.tool.fingerprint !== tool.fingerprint) {
            return { kind: "again" as const, called: known.called };
          }
        }
        if (live.kind === "gone" || live.kind === "unreachable") {
          return {
            kind: "refused" as const,
            called: known.called,
            refusal:
              live.kind === "gone"
                ? refuse("not_found", `${app.name} no longer has this tool. Nothing was done.`)
                : refuse(
                    "unavailable",
                    `${app.name} can't be reached right now. Nothing was done.`,
                  ),
          };
        }
        return known.decide(live.state, live.tool);
      }).pipe(Effect.orElseSucceed(() => cantCheck)),

    /** The tools a run is given. An app that can't be reached is left out, not waited for. */
    catalog: (caller: CheckedRun): Effect.Effect<ConnectionCatalog> =>
      Effect.gen(function* () {
        const { scope } = caller;
        const standing = (yield* isLive(caller)) ? yield* standingOf(caller) : null;
        if (standing === null || standing.isReadOnly) return { tools: [], notice: null };
        const appsNow = inTime(appsOf(scope, standing.chat.projectId));
        const apps = yield* appsNow;
        const onInThread = yield* inTime(makeOnInThread(scope, caller.chatId, standing));
        const usable = yield* Effect.forEach(
          apps.filter((app) => statusOf(app) === "ready" && onInThread(app).isOn),
          (app) =>
            Effect.gen(function* () {
              if (!(yield* inTime(isInProject(scope, standing.chat.projectId, app)))) return [];
              const offered = (yield* listTools(caller, standing, app, "show")) ?? [];
              return [{ connectionId: app.connectionId, rules: app.rules, offered }];
            }).pipe(Effect.orElseSucceed(() => [])),
          { concurrency: 8 },
        );
        let clashes = 0;
        // Once more: which version of a tool counts here shows only when its project has listed.
        const names = namesOf(yield* appsNow, () => {
          clashes += 1;
        });
        if (clashes > 0) {
          yield* Effect.logWarning(`Connected tools left out, as names clash: ${clashes}`);
        }
        return listConnectionTools(names, usable.flat());
      }).pipe(Effect.orElseSucceed(() => ({ tools: [], notice: null }))),
  };
};

export type ConnectionChecks = ReturnType<typeof makeConnectionChecks>;

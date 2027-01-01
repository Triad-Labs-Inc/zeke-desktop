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
const statusOf = ({ status, signInId }: ConnectedApp) =>
  status === "ready" && signInId === null ? "signed_out" : status;

const stateNow = (offered: ReadonlyArray<OfferedTool>, tool: ReviewedTool) => {
  const now = offered.find(({ name }) => name === tool.name);
  return now === undefined ? undefined : toolStateOf(now, tool);
};

/** Where a run stands: its thread, and all it may not go beyond. */
interface Standing {
  readonly chat: StudioChat;
  readonly provider: StudioProvider;
  readonly isReadOnly: boolean;
  readonly permissionMode: StudioPermissionMode;
  /** Every thread above it, and the ones whose agents started it or one of those. */
  readonly above: ReadonlyArray<string>;
  /** An agent started it from a thread that is gone, so nobody can say what that one had. */
  readonly isStarterGone: boolean;
}

export const makeConnectionChecks = (deps: ConnectionChecksDeps) => {
  const { store, directory } = deps;
  const inTime = <A, E>(work: Effect.Effect<A, E>) =>
    Effect.timeout(work, deps.portTimeoutMillis ?? defaultPortTimeoutMillis);

  /**
   * An agent must not get more by starting a thread than it has itself, so the narrowest mode
   * counts of all threads from which agents started this one. This is also what keeps a run
   * without its own setup (`runsWithoutOwnSetup`) from doing more here than its starter may.
   */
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
      let isReadOnly = caller.isReadOnly || chat.access === "read_only";
      let permissionMode = run.target.options.permissionMode;
      let isStarterGone = false;
      const narrowTo = (mode: StudioPermissionMode) => {
        if (permissionModeRank[mode] < permissionModeRank[permissionMode]) permissionMode = mode;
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
      const standing: Standing = {
        chat,
        provider: run.target.provider,
        isReadOnly,
        permissionMode,
        above: Array.from(above),
        isStarterGone,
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
  const appsOf = ({ accountId, workspaceId }: StudioScope) =>
    directory
      .list(accountId)
      .pipe(Effect.map((apps) => apps.filter((app) => app.workspaceIds.includes(workspaceId))));

  const choicesIn = (scope: StudioScope, chatId: string) =>
    directory
      .listConnectionChoices(scope, chatId)
      .pipe(
        Effect.map((choices) => new Map(choices.map((each) => [each.connectionId, each.isOn]))),
      );

  /** Whether an app is on in the thread and used in its project. */
  const makeIsOn = (scope: StudioScope, { chat, above, isStarterGone }: Standing) =>
    Effect.gen(function* () {
      const own = yield* choicesIn(scope, chat.chatId);
      const choicesAbove = yield* Effect.forEach(above, (chatId) => choicesIn(scope, chatId));
      return ({ connectionId, isOnInNewThreads }: ConnectedApp) => {
        const choice = own.get(connectionId);
        return (
          (!isStarterGone || choice === true) &&
          isConnectionOnInThread({
            choice,
            isOnInNewThreads,
            isOnInThreadsAbove: choicesAbove.every(
              (choices) => choices.get(connectionId) ?? isOnInNewThreads,
            ),
          })
        );
      };
    });

  const isInProject = (scope: StudioScope, { chat }: Standing, app: ConnectedApp) =>
    directory
      .getConnectionProjects(scope, app.connectionId)
      .pipe(Effect.map((projectIds) => isConnectionInProject(projectIds, chat.projectId)));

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
      const named = namesOf(yield* appsOf(scope)).get(agentToolName);
      if (named === undefined) return no(unknownTool);
      const { connection: app, tool } = named;
      const called: CalledTool = { app, tool, provider: standing.provider };
      if (!(yield* isInProject(scope, standing, app))) {
        return no(
          refuse("not_allowed", `${app.name} isn't used in this project. Nothing was done.`),
          called,
        );
      }
      if (!(yield* makeIsOn(scope, standing))(app)) {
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
      const allowances = yield* directory.listConnectionAllowances(scope, caller.chatId);
      const facts: Omit<ConnectionCallFacts, "toolState"> = {
        rule: connectionRuleOf(app.rules, tool),
        group: tool.group,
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
      const decide = (toolState: ConnectionCallFacts["toolState"]): CheckedCall => {
        const decision = decideConnectionCall({ ...facts, toolState });
        return decision.kind === "refuse"
          ? no(refuse("not_allowed", reasonIn(app.name)[decision.reason]), called)
          : { kind: "cleared", ...called, decision };
      };
      return { kind: "known" as const, called, decide };
    }).pipe(inTime);

  const listTools = (scope: StudioScope, { connectionId }: ConnectedApp, use: ToolListUse) =>
    Effect.tryPromise({
      try: (signal) =>
        deps.upstream.listTools({ accountId: scope.accountId, connectionId }, signal, use),
      catch: () => new AppUnreachable(),
    }).pipe(
      Effect.timeoutOrElse({
        duration: deps.listTimeoutMillis ?? defaultListTimeoutMillis,
        orElse: () => Effect.fail(new AppUnreachable()),
      }),
    );

  return {
    /** Ends what a port was asked for when it takes too long, in an uninterruptible region too. */
    inTime,

    /** Every check but whether the app still offers the tool as it was: for a change meanwhile. */
    recheck: (caller: CheckedRun, agentToolName: string): Effect.Effect<CheckedCall> =>
      checkKnown(caller, agentToolName).pipe(
        Effect.map((known) => (known.kind === "known" ? known.decide("known") : known)),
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
        // Before the app is asked for anything.
        const before = known.decide("known");
        if (before.kind === "refused") return before;
        const { app, tool } = known.called;
        const state = yield* listTools(caller.scope, app, { since }).pipe(
          Effect.map((offered) => (offered === null ? "old" : (stateNow(offered, tool) ?? "gone"))),
          Effect.orElseSucceed(() => "unreachable" as const),
        );
        if (state === "old") return { kind: "again" as const, called: known.called };
        if (state === "gone" || state === "unreachable") {
          return {
            kind: "refused" as const,
            called: known.called,
            refusal:
              state === "gone"
                ? refuse("not_found", `${app.name} no longer has this tool. Nothing was done.`)
                : refuse(
                    "unavailable",
                    `${app.name} can't be reached right now. Nothing was done.`,
                  ),
          };
        }
        return known.decide(state);
      }).pipe(Effect.orElseSucceed(() => cantCheck)),

    /** The tools a run is given. An app that can't be reached is left out, not waited for. */
    catalog: (caller: CheckedRun): Effect.Effect<ConnectionCatalog> =>
      Effect.gen(function* () {
        const { scope } = caller;
        const standing = (yield* isLive(caller)) ? yield* standingOf(caller) : null;
        if (standing === null || standing.isReadOnly) return { tools: [], notice: null };
        const apps = yield* inTime(appsOf(scope));
        const isOn = yield* inTime(makeIsOn(scope, standing));
        const usable = yield* Effect.forEach(
          apps.filter((app) => statusOf(app) === "ready" && isOn(app)),
          (app) =>
            Effect.gen(function* () {
              if (!(yield* inTime(isInProject(scope, standing, app)))) return [];
              const offered = (yield* listTools(scope, app, "show")) ?? [];
              return [{ connectionId: app.connectionId, rules: app.rules, offered }];
            }).pipe(Effect.orElseSucceed(() => [])),
          { concurrency: 8 },
        );
        let clashes = 0;
        const names = namesOf(apps, () => {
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

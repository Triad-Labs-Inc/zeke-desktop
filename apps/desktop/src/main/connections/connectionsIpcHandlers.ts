import {
  AccountId,
  ConnectionAccessRuleSchema,
  ConnectionId,
  ConnectionToolGroupSchema,
  ConnectionToolView,
  RemoteConnectionServer,
  StudioIsoTimestamp,
  StudioNonEmptyId,
  EnvironmentName,
  StudioChatId,
  StudioCodebaseId,
  StudioProjectId,
  StudioProvider,
  WorkspaceId,
} from "@zeke/shared";
import { connectionLimits } from "@zeke/shared/connectionRules";
import { localServerLimits } from "@zeke/shared/localServerRules";
import { Context, Effect, Layer, Option, Redacted, Schema, Stream } from "effect";
import {
  connectionImportLimits,
  type ConnectionImportResult,
  type ConnectionImportReview,
  type NativeConnectionDuplicate,
} from "../../connectionImportsIpc.ts";
import type {
  ConnectionActivityPage,
  ConnectionEncoded,
  ConnectionsAnswer,
  ConnectionsOverview,
  ConnectionSuggestions,
} from "../../connectionsIpc.ts";
import { summaryOf } from "../../connectionSummary.ts";
import { IpcChannel } from "../../ipc.ts";
import type {
  ConnectionProject,
  LocalServerDetails,
  LocalServerReviewed,
  LocalServerTrusted,
  LocalValue,
} from "../../localServersIpc.ts";
import { Accounts } from "../accounts/Accounts.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { type DesktopConnectionView, encodeConnectionView } from "./connectionCatalog.ts";
import {
  type ConnectionsFailure,
  ConnectionsListener,
  type ConnectionsScope,
  ConnectionsService,
} from "./ConnectionsService.ts";
import { ConnectionSuggester } from "./suggestions/ConnectionSuggester.ts";

/**
 * The main process's answers to the window's calls for Settings ›
 * Connections. The window is not trusted: its arguments are decoded first,
 * and the account and workspace it names only have to be the ones main has
 * selected. What is done is done for main's own.
 *
 * Nothing here logs an id, a name or an address.
 */

/** What people read when something goes wrong. */
export const connectionsNotices = {
  elsewhere: "You are in another workspace now. Try again.",
  notLoaded: "Zeke could not load this. Try again in a moment.",
  notSaved: "Zeke could not save that. Try again in a moment.",
  notCleared: "Zeke could not clear that. Try again in a moment.",
  notStarted: "Zeke could not start that. Try again in a moment.",
  notALink: "That is not a link Zeke can use. It starts with https://.",
  unreachable: "The app did not answer. Try again in a moment.",
  signedOut: "You are signed out of this app. Sign in again first.",
  limit: "You have as many connections as Zeke can hold. Disconnect one first.",
  notYourWorkspace: "You are not in all of these workspaces any more. Choose again.",
  attemptOver: "That took too long, so nothing was saved. Try again.",
  changed: "The app changed this tool meanwhile, so nothing was saved. Here is how it is now.",
  notChosen: "Zeke could not open that. Try again in a moment.",
  notReviewed: "Zeke could not check that command. Try again in a moment.",
  notKept: "Zeke can’t keep one of these values. Take it out, and set it before you open Zeke.",
  reviewOver: "Zeke does not have this command in mind any more. Check it once more.",
  projectGone: "One of these projects is gone. Choose again.",
  setupChanged:
    "Your agents’ settings for it changed meanwhile. Nothing was saved. Look at it once more.",
  foundChanged: "The app changed its tools meanwhile. Check the link again.",
} as const;

const AttemptId = Schema.String.check(Schema.isUUID());
const SeenTool = Schema.Struct({
  name: ConnectionToolView.fields.name,
  fingerprint: ConnectionToolView.fields.fingerprint,
});
const most = Schema.isMaxLength(connectionLimits.maxToolsPerConnection);

const isServer = Schema.is(RemoteConnectionServer);

const SomeProjectIds = Schema.Array(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
).check(Schema.isMinLength(1), Schema.isMaxLength(1_000));

const CandidateId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));

const Target = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("app"),
    appId: StudioNonEmptyId,
    access: Schema.Literals(["all", "read"]),
    candidateId: Schema.optionalKey(CandidateId),
  }),
  Schema.Struct({
    kind: Schema.Literal("link"),
    url: Schema.Trim.check(Schema.isMaxLength(2_048)),
    candidateId: Schema.optionalKey(CandidateId),
  }),
  Schema.Struct({ kind: Schema.Literal("connection"), connectionId: ConnectionId }),
]);

const RuleChange = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("group"),
    group: ConnectionToolGroupSchema,
    rule: ConnectionAccessRuleSchema,
    seen: Schema.Array(SeenTool).check(most),
  }),
  Schema.Struct({
    kind: Schema.Literal("tool"),
    tool: SeenTool,
    rule: ConnectionAccessRuleSchema,
  }),
]);

const LinkedApp = Schema.Struct({
  name: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  tools: Schema.Array(
    Schema.Struct({ ...SeenTool.fields, rule: ConnectionAccessRuleSchema }),
  ).check(most),
});

const Named = { accountId: AccountId, workspaceId: WorkspaceId };
const Attempt = { ...Named, attemptId: AttemptId };
const One = { ...Named, connectionId: ConnectionId };
const decodeNamed = Schema.decodeUnknownOption(Schema.Struct(Named));
const decodeStart = Schema.decodeUnknownOption(Schema.Struct({ ...Attempt, target: Target }));
const decodeAttempt = Schema.decodeUnknownOption(Schema.Struct(Attempt));
const decodeLinkedApp = Schema.decodeUnknownOption(
  Schema.Struct({ ...Attempt, choice: LinkedApp }),
);
const decodeOne = Schema.decodeUnknownOption(Schema.Struct(One));
const decodeSwitch = Schema.decodeUnknownOption(Schema.Struct({ ...One, isOn: Schema.Boolean }));
const decodeWorkspaces = Schema.decodeUnknownOption(
  Schema.Struct({
    ...One,
    workspaceIds: Schema.Array(WorkspaceId).check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
  }),
);
const decodeRule = Schema.decodeUnknownOption(Schema.Struct({ ...One, change: RuleChange }));

const decodeActivity = Schema.decodeUnknownOption(
  Schema.Struct({
    ...One,
    before: Schema.NullOr(
      Schema.Struct({ startedAt: StudioIsoTimestamp, activityId: StudioNonEmptyId }),
    ),
  }),
);
const ProjectIds = Schema.NullOr(SomeProjectIds);
const EnvironmentNames = Schema.Array(EnvironmentName).check(Schema.isMaxLength(50));
const Draft = {
  name: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  commandLine: Schema.String.check(Schema.isMaxLength(32_768)),
  folder: Schema.String.check(Schema.isMaxLength(4_096)),
  environmentNames: EnvironmentNames,
};
const decodeProjects = Schema.decodeUnknownOption(
  Schema.Struct({ ...One, projectIds: ProjectIds }),
);
const decodeNames = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Named,
    connectionId: Schema.NullOr(ConnectionId),
    names: EnvironmentNames,
  }),
);
const decodeReview = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Named,
    toReview: Schema.Union([
      Schema.Struct({ ...Draft, kind: Schema.Literal("new"), projectIds: ProjectIds }),
      Schema.Struct({ ...Draft, kind: Schema.Literal("change"), connectionId: ConnectionId }),
    ]),
  }),
);
const decodeTrust = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Named,
    reviewId: AttemptId,
    values: Schema.Record(
      EnvironmentName,
      Schema.String.check(Schema.isMaxLength(localServerLimits.maxEnvironmentValueLength)),
    ),
  }),
);

const decodePicks = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Named,
    candidateIds: Schema.Array(StudioNonEmptyId).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(connectionImportLimits.maxPicks),
    ),
  }),
);
const decodeOwnCopies = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Named,
    place: Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("thread"),
        provider: StudioProvider,
        chatId: StudioChatId,
      }),
      Schema.Struct({
        kind: Schema.Literal("new_thread"),
        provider: StudioProvider,
        projectId: Schema.NullOr(StudioProjectId),
        codebaseId: Schema.NullOr(StudioCodebaseId),
      }),
      Schema.Struct({ kind: Schema.Literal("connection"), connectionId: ConnectionId }),
    ]),
  }),
);
const decodeFile = Schema.decodeUnknownOption(
  Schema.Struct({ ...Named, file: Schema.String.check(Schema.isMaxLength(32_768)) }),
);

type Answers<Value> = (input: unknown) => Effect.Effect<ConnectionsAnswer<Value>>;

export interface ConnectionsIpcHandlers {
  readonly [IpcChannel.getConnections]: Answers<ConnectionsOverview>;
  readonly [IpcChannel.getConnectionSuggestions]: Answers<ConnectionSuggestions | null>;
  readonly [IpcChannel.startConnecting]: Answers<null>;
  readonly [IpcChannel.openConnectingPage]: Answers<null>;
  readonly [IpcChannel.cancelConnecting]: Answers<null>;
  readonly [IpcChannel.addLinkedApp]: Answers<ConnectionEncoded>;
  readonly [IpcChannel.setConnectionRule]: Answers<ConnectionEncoded>;
  readonly [IpcChannel.readConnection]: Answers<ConnectionEncoded>;
  readonly [IpcChannel.setConnectionWorkspaces]: Answers<ConnectionEncoded>;
  readonly [IpcChannel.setConnectionOnInNewThreads]: Answers<ConnectionEncoded>;
  readonly [IpcChannel.setConnectionStillAsks]: Answers<ConnectionEncoded>;
  readonly [IpcChannel.tryConnectionAgain]: Answers<ConnectionEncoded>;
  readonly [IpcChannel.disconnectConnection]: Answers<null>;
  readonly [IpcChannel.readConnectionActivity]: Answers<ConnectionActivityPage>;
  readonly [IpcChannel.clearConnectionActivity]: Answers<null>;
  readonly [IpcChannel.getConnectionProjects]: Answers<ReadonlyArray<ConnectionProject>>;
  readonly [IpcChannel.setConnectionProjects]: Answers<ConnectionEncoded>;
  readonly [IpcChannel.chooseLocalFolder]: Answers<string | null>;
  readonly [IpcChannel.findLocalValues]: Answers<ReadonlyArray<LocalValue>>;
  readonly [IpcChannel.reviewLocalServer]: Answers<LocalServerReviewed>;
  readonly [IpcChannel.trustLocalServer]: Answers<LocalServerTrusted>;
  readonly [IpcChannel.readLocalServer]: Answers<LocalServerDetails>;
  readonly [IpcChannel.stopLocalServerStart]: Answers<null>;
  readonly [IpcChannel.showLocalScript]: Answers<null>;
  readonly [IpcChannel.reviewAgentSetups]: Answers<ConnectionImportReview>;
  readonly [IpcChannel.bringInFromAgents]: Answers<ReadonlyArray<ConnectionImportResult>>;
  readonly [IpcChannel.findOwnCopies]: Answers<ReadonlyArray<NativeConnectionDuplicate>>;
  readonly [IpcChannel.showAgentSetup]: Answers<null>;
}

const problem = (message: string) => ({ status: "error", message }) as const;
const done = <Value>(value: Value) => ({ status: "done", value }) as const;
const isGone = (failure: ConnectionsFailure) => failure.reason === "gone";
const isChanged = (failure: ConnectionsFailure) => failure.reason === "changed";

/** Far more than can still be cancelled. */
const maxAttemptsKept = 20;

const makeConnectionsIpcHandlers = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const workspaces = yield* Workspaces;
  const connections = yield* ConnectionsService;
  const listener = yield* ConnectionsListener;
  const suggester = yield* ConnectionSuggester;

  /**
   * Where the person was when each of the last attempts began, oldest first. Also of one that is
   * over, as a cancel can cross with the news of what it saved, and another can begin in between.
   */
  const attempts = new Map<string, ConnectionsScope>();
  const noteAttempt = (attemptId: string, scope: ConnectionsScope) => {
    attempts.set(attemptId, scope);
    for (const oldest of attempts.keys()) {
      if (attempts.size <= maxAttemptsKept) return;
      attempts.delete(oldest);
    }
  };

  /** The account and workspace on screen, by main's own record. */
  const selected = Effect.gen(function* (): Effect.fn.Return<ConnectionsScope | undefined> {
    const { selected: scope } = yield* workspaces.view;
    const { accounts: known } = yield* accounts.view;
    const account = known.find((one) => one.id === scope?.accountId);
    return scope === null || account === undefined || account.status === "signed-out"
      ? undefined
      : scope;
  });

  const isOnScreen = ({ accountId, workspaceId }: ConnectionsScope) =>
    Effect.map(
      selected,
      (scope) => scope?.accountId === accountId && scope.workspaceId === workspaceId,
    );

  // What happens in an account or workspace that is not on screen is not the window's to know.
  yield* connections.events.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        if (yield* isOnScreen(event)) {
          yield* listener.notify(event);
        }
      }),
    ),
    Effect.forkScoped,
  );

  const refusal = (reason: ConnectionsFailure["reason"], otherwise: string) => {
    switch (reason) {
      case "gone":
        return { status: "ended" } as const;
      case "unreachable":
        return problem(connectionsNotices.unreachable);
      case "signed_out":
        return problem(connectionsNotices.signedOut);
      case "limit":
        return problem(connectionsNotices.limit);
      case "not_kept":
        return problem(connectionsNotices.notKept);
      case "setup_changed":
        return problem(connectionsNotices.setupChanged);
      case "changed":
      case "not_saved":
        return problem(otherwise);
    }
    return reason satisfies never;
  };

  const answer =
    <Request extends { readonly accountId: string; readonly workspaceId: string }, Value>(
      decode: (input: unknown) => Option.Option<Request>,
      otherwise: string,
      act: (
        scope: ConnectionsScope,
        request: Request,
      ) => Effect.Effect<ConnectionsAnswer<Value>, ConnectionsFailure>,
    ): Answers<Value> =>
    (input) =>
      Effect.gen(function* (): Effect.fn.Return<ConnectionsAnswer<Value>> {
        if (!(yield* connections.isEnabled)) {
          return { status: "off" };
        }
        const request = decode(input);
        if (Option.isNone(request)) {
          yield* Effect.logWarning(
            "The window sent a connections request that is not valid; nothing was done.",
          );
          return problem(otherwise);
        }
        const scope = yield* selected;
        if (
          scope?.accountId !== request.value.accountId ||
          scope.workspaceId !== request.value.workspaceId
        ) {
          return problem(connectionsNotices.elsewhere);
        }
        return yield* act(scope, request.value).pipe(
          Effect.catch((failure) => Effect.succeed(refusal(failure.reason, otherwise))),
        );
      });

  const nothing = Effect.map(() => done(null));
  const asView = Effect.map((view: DesktopConnectionView) => done(encodeConnectionView(view)));

  /** An attempt that is over has nothing left to act on, which is not a lost connection. */
  const attemptOver = <Value>(
    acting: Effect.Effect<ConnectionsAnswer<Value>, ConnectionsFailure>,
  ): Effect.Effect<ConnectionsAnswer<Value>, ConnectionsFailure> =>
    acting.pipe(
      Effect.catchIf(isGone, () => Effect.succeed(problem(connectionsNotices.attemptOver))),
    );

  /** It was archived since the window listed it. */
  const projectGone = <Value>(
    acting: Effect.Effect<ConnectionsAnswer<Value>, ConnectionsFailure>,
  ): Effect.Effect<ConnectionsAnswer<Value>, ConnectionsFailure> =>
    acting.pipe(
      Effect.catchIf(isChanged, () => Effect.succeed(problem(connectionsNotices.projectGone))),
    );

  /** Whether main itself lists all of `workspaceIds` for the account. */
  const areTheirs = (accountId: string, workspaceIds: ReadonlyArray<string>) =>
    Effect.map(workspaces.view, (view) => {
      const listed = view.accounts.find((one) => one.accountId === accountId)?.workspaces ?? [];
      return workspaceIds.every((id) => listed.some((workspace) => workspace.id === id));
    });

  const { notLoaded, notCleared, notSaved, notStarted, notChosen, notReviewed, foundChanged } =
    connectionsNotices;
  const handlers: ConnectionsIpcHandlers = {
    [IpcChannel.getConnections]: answer(decodeNamed, notLoaded, (scope) =>
      Effect.map(
        Effect.all([connections.list(scope), connections.directory, connections.storage(scope)]),
        ([list, apps, storage]): ConnectionsAnswer<ConnectionsOverview> =>
          done({
            connections: list.map((view) => summaryOf(encodeConnectionView(view))),
            apps,
            storage,
          }),
      ),
    ),
    [IpcChannel.getConnectionSuggestions]: answer(decodeNamed, notLoaded, (scope) =>
      Effect.gen(function* (): Effect.fn.Return<
        ConnectionsAnswer<ConnectionSuggestions | null>,
        ConnectionsFailure
      > {
        const list = yield* connections.list(scope);
        const apps = (yield* connections.directory).filter(
          (app) => !list.some((one) => one.appId === app.appId),
        );
        const suggestions = yield* suggester.suggest(scope, apps);
        // Looking takes a while, and it says something of what the person does there.
        return (yield* isOnScreen(scope))
          ? done(suggestions)
          : problem(connectionsNotices.elsewhere);
      }),
    ),
    [IpcChannel.startConnecting]: answer(decodeStart, notStarted, (scope, { attemptId, target }) =>
      target.kind === "link" && !isServer({ _tag: "remote", url: target.url })
        ? Effect.succeed(problem(connectionsNotices.notALink))
        : Effect.suspend(() => {
            noteAttempt(attemptId, scope);
            return connections.startConnecting(scope, attemptId, target).pipe(
              Effect.tapError(() => Effect.sync(() => attempts.delete(attemptId))),
              nothing,
            );
          }),
    ),
    [IpcChannel.openConnectingPage]: answer(decodeAttempt, notStarted, (scope, { attemptId }) =>
      connections.openConnectingPage(scope, attemptId).pipe(nothing, attemptOver),
    ),
    // Wherever the person is by now: leaving a workspace is what cancels.
    [IpcChannel.cancelConnecting]: (input) =>
      Effect.gen(function* () {
        if (!(yield* connections.isEnabled)) {
          return { status: "off" };
        }
        const request = decodeAttempt(input);
        if (Option.isNone(request)) {
          return problem(notStarted);
        }
        const { attemptId } = request.value;
        const scope = attempts.get(attemptId);
        if (scope !== undefined) {
          yield* connections.cancelConnecting(scope, attemptId);
        }
        return done(null);
      }),
    [IpcChannel.addLinkedApp]: answer(decodeLinkedApp, notSaved, (scope, { attemptId, choice }) =>
      connections.addLinkedApp(scope, attemptId, choice).pipe(
        asView,
        Effect.catchIf(isChanged, () => Effect.succeed(problem(foundChanged))),
        attemptOver,
      ),
    ),
    [IpcChannel.setConnectionRule]: answer(
      decodeRule,
      notSaved,
      (scope, { connectionId, change }) =>
        connections.setRule(scope, connectionId, change).pipe(
          asView,
          Effect.catchIf(isChanged, () =>
            Effect.map(connections.read(scope, connectionId), (view) => ({
              status: "changed" as const,
              message: connectionsNotices.changed,
              connection: encodeConnectionView(view),
            })),
          ),
        ),
    ),
    [IpcChannel.readConnection]: answer(decodeOne, notLoaded, (scope, { connectionId }) =>
      connections.read(scope, connectionId).pipe(asView),
    ),
    [IpcChannel.setConnectionWorkspaces]: answer(
      decodeWorkspaces,
      notSaved,
      (scope, { connectionId, workspaceIds }) =>
        Effect.gen(function* (): Effect.fn.Return<
          ConnectionsAnswer<ConnectionEncoded>,
          ConnectionsFailure
        > {
          return (yield* areTheirs(scope.accountId, workspaceIds))
            ? yield* connections.setWorkspaces(scope, connectionId, workspaceIds).pipe(asView)
            : problem(connectionsNotices.notYourWorkspace);
        }),
    ),
    [IpcChannel.setConnectionOnInNewThreads]: answer(
      decodeSwitch,
      notSaved,
      (scope, { connectionId, isOn }) =>
        connections.setOnInNewThreads(scope, connectionId, isOn).pipe(asView),
    ),
    [IpcChannel.setConnectionStillAsks]: answer(
      decodeSwitch,
      notSaved,
      (scope, { connectionId, isOn }) =>
        connections.setStillAsksInFullAccess(scope, connectionId, isOn).pipe(asView),
    ),
    [IpcChannel.tryConnectionAgain]: answer(
      decodeOne,
      connectionsNotices.unreachable,
      (scope, { connectionId }) => connections.tryAgain(scope, connectionId).pipe(asView),
    ),
    [IpcChannel.disconnectConnection]: answer(decodeOne, notSaved, (scope, { connectionId }) =>
      connections.disconnect(scope, connectionId).pipe(nothing),
    ),
    [IpcChannel.readConnectionActivity]: answer(
      decodeActivity,
      notLoaded,
      (scope, { connectionId, before }) =>
        connections.readActivity(scope, connectionId, before).pipe(Effect.map(done)),
    ),
    [IpcChannel.clearConnectionActivity]: answer(decodeOne, notCleared, (scope, { connectionId }) =>
      connections.clearActivity(scope, connectionId).pipe(nothing),
    ),
    [IpcChannel.getConnectionProjects]: answer(decodeNamed, notLoaded, (scope) =>
      connections.projects(scope).pipe(Effect.map(done)),
    ),
    [IpcChannel.setConnectionProjects]: answer(
      decodeProjects,
      notSaved,
      (scope, { connectionId, projectIds }) =>
        connections.setProjects(scope, connectionId, projectIds).pipe(asView, projectGone),
    ),
    [IpcChannel.chooseLocalFolder]: answer(decodeNamed, notChosen, () =>
      connections.local.chooseFolder().pipe(Effect.map(done)),
    ),
    [IpcChannel.findLocalValues]: answer(decodeNames, notLoaded, (scope, { connectionId, names }) =>
      connections.local.findValues(scope, connectionId, names).pipe(Effect.map(done)),
    ),
    [IpcChannel.reviewLocalServer]: answer(decodeReview, notReviewed, (scope, { toReview }) =>
      connections.local.review(scope, toReview).pipe(Effect.map(done), projectGone),
    ),
    [IpcChannel.trustLocalServer]: answer(decodeTrust, notSaved, (scope, { reviewId, values }) =>
      connections.local.trust(scope, reviewId, Redacted.make(values)).pipe(
        Effect.map((trusted): ConnectionsAnswer<LocalServerTrusted> =>
          done(
            trusted.kind === "trusted"
              ? { kind: "trusted", connection: encodeConnectionView(trusted.connection) }
              : trusted,
          ),
        ),
        projectGone,
        Effect.catchIf(isGone, () => Effect.succeed(problem(connectionsNotices.reviewOver))),
      ),
    ),
    [IpcChannel.readLocalServer]: answer(decodeOne, notLoaded, (scope, { connectionId }) =>
      connections.local.read(scope, connectionId).pipe(Effect.map(done)),
    ),
    [IpcChannel.stopLocalServerStart]: answer(decodeOne, notSaved, (scope, { connectionId }) =>
      connections.local.stopStart(scope, connectionId).pipe(nothing),
    ),
    [IpcChannel.showLocalScript]: answer(decodeOne, notChosen, (scope, { connectionId }) =>
      connections.local.showScript(scope, connectionId).pipe(nothing),
    ),
    [IpcChannel.reviewAgentSetups]: answer(decodeNamed, notLoaded, (scope) =>
      connections.imports.review(scope).pipe(Effect.map(done)),
    ),
    [IpcChannel.bringInFromAgents]: answer(decodePicks, notSaved, (scope, { candidateIds }) =>
      connections.imports.bringIn(scope, candidateIds).pipe(Effect.map(done)),
    ),
    [IpcChannel.findOwnCopies]: answer(decodeOwnCopies, notLoaded, (scope, { place }) =>
      connections.imports.ownCopies(scope, place).pipe(Effect.map(done)),
    ),
    [IpcChannel.showAgentSetup]: answer(decodeFile, notChosen, (scope, { file }) =>
      connections.imports.showFile(scope, file).pipe(
        nothing,
        Effect.catchIf(isGone, () => Effect.succeed(problem(notChosen))),
      ),
    ),
  };
  return handlers;
});

export class ConnectionsCalls extends Context.Service<ConnectionsCalls, ConnectionsIpcHandlers>()(
  "@zeke/desktop/ConnectionsCalls",
) {
  static readonly layer = Layer.effect(ConnectionsCalls, makeConnectionsIpcHandlers);
}

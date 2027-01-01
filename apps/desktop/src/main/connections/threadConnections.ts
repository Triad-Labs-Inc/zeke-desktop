import { connectionRuleOf, type StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import type {
  StudioAnswer,
  StudioThreadConnections,
  StudioThreadConnectionsRequest,
} from "../../studioIpc.ts";
import type { StudioStoreService } from "../studio/store/StudioStore.ts";
import { type AppInThread, type ConnectionChecks, statusOf } from "./connectionChecks.ts";
import type { ConnectionDirectoryPort } from "./connectionPorts.ts";

/**
 * What the person sees and chooses of their apps in one thread. Every call checks the thread, the
 * app and the workspace again, and answers how it all is afterwards.
 */

type Refused = Extract<StudioAnswer<never>, { readonly ok: false }>;

const no = (error: Refused["error"], message: string): Refused => ({ ok: false, error, message });

const noThread = no("not_found", "This thread is gone.");
const noApp = no("not_found", "This app is no longer connected.");
const cantRead = no("internal_error", "Zeke couldn’t read your apps. Try again.");
const cantSave = no("internal_error", "Zeke couldn’t save this. Try again.");

/** The newest ones of a thread; a longer thread keeps the rest in Settings. */
const maxActivity = 200;

const viewOf = ({ app, ...inThread }: AppInThread) => ({
  connectionId: app.connectionId,
  appId: app.appId,
  name: app.name,
  status: statusOf(app) === "ready" ? app.seenStatus : statusOf(app),
  stillAsksInFullAccess: app.stillAsksInFullAccess,
  ...inThread,
});

export const makeThreadConnections = (deps: {
  readonly store: Pick<
    StudioStoreService,
    | "getChat"
    | "getProject"
    | "setConnectionChoice"
    | "getConnectionProjects"
    | "setConnectionProjects"
    | "listConnectionActivity"
  >;
  readonly directory: ConnectionDirectoryPort;
  readonly checks: Pick<ConnectionChecks, "inThread" | "inTime">;
  readonly changed: (accountId: string) => Effect.Effect<void>;
}) => {
  const { store, directory, checks } = deps;

  const threadOf = (scope: StudioScope, chatId: string) =>
    store
      .getChat(scope, chatId)
      .pipe(Effect.map((chat) => (chat === undefined || chat.deletedAt !== null ? null : chat)));

  const read = (
    scope: StudioScope,
    { chatId, projectId }: Pick<StudioThreadConnectionsRequest, "chatId" | "projectId">,
  ): Effect.Effect<StudioAnswer<StudioThreadConnections>> =>
    Effect.gen(function* () {
      const chat = chatId === null ? null : yield* threadOf(scope, chatId);
      if (chatId !== null && chat === null) return noThread;
      const { isReadOnly, apps } = yield* checks.inThread(
        scope,
        chat,
        chat === null ? projectId : chat.projectId,
      );
      const { entries } =
        chatId === null
          ? { entries: [] }
          : yield* store.listConnectionActivity(scope, { chatId, limit: maxActivity });
      const isBlocked = (connectionId: string, tool: Parameters<typeof connectionRuleOf>[1]) => {
        const rules = apps.find(({ app }) => app.connectionId === connectionId)?.app.rules;
        return rules !== undefined && connectionRuleOf(rules, tool) === "block";
      };
      return {
        ok: true as const,
        data: {
          isReadOnly,
          connections: apps.map(viewOf),
          activity: entries.map((entry) => ({
            ...entry,
            isBlockedNow: isBlocked(entry.connectionId, {
              name: entry.toolName,
              group: entry.group,
            }),
          })),
        },
      };
    }).pipe(Effect.orElseSucceed(() => cantRead));

  return {
    read,

    choose: (
      scope: StudioScope,
      choice: { readonly chatId: string; readonly connectionId: string; readonly isOn: boolean },
    ): Effect.Effect<StudioAnswer<StudioThreadConnections | null>> =>
      Effect.gen(function* () {
        const { chatId, connectionId, isOn } = choice;
        const chat = yield* threadOf(scope, chatId);
        if (chat === null) return noThread;
        const { isReadOnly, apps } = yield* checks.inThread(scope, chat);
        const found = apps.find(({ app }) => app.connectionId === connectionId);
        if (found === undefined) return noApp;
        const { name } = found.app;
        // Off is always taken: it only ever leaves an agent with less.
        if (isOn) {
          if (isReadOnly) return no("invalid_state", "This thread may only read.");
          if (found.isOutsideWorkspace || found.isOutsideProject) {
            return no("invalid_state", `${name} isn’t used here.`);
          }
          if (found.isOffAbove) {
            return no("invalid_state", `${name} is off in the thread that started this one.`);
          }
        }
        yield* store.setConnectionChoice(scope, chatId, connectionId, isOn);
        yield* deps.changed(scope.accountId);
        const after = yield* read(scope, { chatId, projectId: null });
        return after.ok ? after : { ok: true as const, data: null };
      }).pipe(Effect.orElseSucceed(() => cantSave)),

    /** "Add here": the app may be used in one more project. */
    addToProject: (
      scope: StudioScope,
      { projectId, connectionId }: { readonly projectId: string; readonly connectionId: string },
    ): Effect.Effect<StudioAnswer<{ readonly added: true }>> =>
      Effect.gen(function* () {
        const project = yield* store.getProject(scope, projectId);
        if (project === undefined) return no("not_found", "This project is gone.");
        const apps = yield* checks.inTime(directory.list(scope.accountId));
        const app = apps.find((each) => each.connectionId === connectionId);
        if (app === undefined || !app.workspaceIds.includes(scope.workspaceId)) return noApp;
        const projectIds = yield* store.getConnectionProjects(scope, connectionId);
        // `null` is all of them.
        if (projectIds !== null && !projectIds.includes(projectId)) {
          yield* store.setConnectionProjects(scope, connectionId, [...projectIds, projectId]);
          yield* deps.changed(scope.accountId);
        }
        return { ok: true as const, data: { added: true as const } };
      }).pipe(
        // Archived since it was read above.
        Effect.catchTag("StudioNotFoundError", () =>
          Effect.succeed(no("not_found", "This project is gone.")),
        ),
        Effect.orElseSucceed(() => cantSave),
      ),
  };
};

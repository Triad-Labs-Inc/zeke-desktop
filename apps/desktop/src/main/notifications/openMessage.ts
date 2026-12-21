import { Deferred, Effect, Option, Ref } from "effect";
import { Channels } from "../channels/Channels.ts";
import { Messages } from "../messages/Messages.ts";
import { makePagingTask } from "../messages/openMessageOnScreen.ts";
import { pageBackTimeout, pageBackTo } from "../messages/pageBackTo.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import type { NotificationTarget } from "./notificationRules.ts";

/**
 * Opening one message in the person's own channel list, as a
 * notification's click does (`Notifications`), and a message link clicked
 * in the app (`MessageLinks`): its workspace through `Workspaces.select`,
 * then its channel through `Channels.select` once the list on screen
 * holds it, then for a plain reply its thread (`Messages.openThread`),
 * and the message brought into view (`Messages.revealMessage`).
 *
 * One open waits at a time; a newer one replaces it. A list on screen that
 * lacks the channel (joined or started since it loaded) is loaded again,
 * once; a list that still lacks it, or none that has it within
 * {@link openWaitMillis}, gives the open up as `notListed`. An open whose
 * workspace is no longer the one selected, or whose person chose another
 * channel meanwhile, is `dropped`: the app stays where they put it.
 */

/** How long an open waits for its channel to appear in the list on screen. */
export const openWaitMillis = 10_000;

/**
 * How an open ended: see the top of this file. `notListed` carries
 * `isStillLatest`, which stops being `true` as soon as a newer open
 * (another message link or a notification click) starts.
 */
export type OpenOutcome =
  | { readonly kind: "opened" }
  | { readonly kind: "dropped" }
  | { readonly kind: "notListed"; readonly isStillLatest: Effect.Effect<boolean> };

/**
 * An open waiting for its channel in the list on screen, numbered, with
 * the channel on screen when it began waiting (`before`, taken once a list
 * is known): another one means the person chose a channel themselves.
 */
interface PendingOpen extends NotificationTarget {
  readonly id: number;
  readonly before: string | undefined;
  /** Loading the list again for a channel it lacked: not yet, under way, or done. */
  readonly reload: "no" | "running" | "done";
  readonly outcome: Deferred.Deferred<OpenOutcome>;
}

export const makeMessageOpener = Effect.gen(function* () {
  const workspaces = yield* Workspaces;
  const channels = yield* Channels;
  const messages = yield* Messages;
  const scope = yield* Effect.scope;
  const paging = yield* makePagingTask;
  const pendingOpen = yield* Ref.make<PendingOpen | undefined>(undefined);
  let opensAsked = 0;

  /** Takes the open numbered `id` out of waiting, if it still waits. */
  const take = (id: number) =>
    Ref.modify(pendingOpen, (current) =>
      current?.id === id ? ([current, undefined] as const) : ([undefined, current] as const),
    );

  const notListedOutcome = (id: number): OpenOutcome => ({
    kind: "notListed",
    isStillLatest: Effect.sync(() => opensAsked === id),
  });

  /** Ends the open numbered `id` with `outcome`, if it still waits. */
  const end = (id: number, outcome: OpenOutcome) =>
    Effect.gen(function* () {
      const taken = yield* take(id);
      if (taken !== undefined) {
        yield* Deferred.succeed(taken.outcome, outcome);
      }
    });

  /** Sets how far the open numbered `id` got loading its list again, if it still waits. */
  const setReload = (id: number, reload: PendingOpen["reload"]) =>
    Ref.update(pendingOpen, (current) => (current?.id === id ? { ...current, reload } : current));

  /**
   * Takes the open's channel when the list on screen holds it. Run at the
   * open, and after every change of the channel lists (`listChanged`).
   */
  const openWhenListed: Effect.Effect<void> = Effect.gen(function* () {
    const pending = yield* Ref.get(pendingOpen);
    if (pending === undefined) {
      return;
    }
    const { accountId, workspaceId, channelId } = pending.key;
    const selected = (yield* workspaces.view).selected;
    if (selected?.accountId !== accountId || selected.workspaceId !== workspaceId) {
      // The person went elsewhere, or the workspace is not in the rail.
      yield* end(pending.id, { kind: "dropped" });
      return;
    }
    const list = yield* channels.listOnScreen;
    if (list === undefined || list.accountId !== accountId || list.workspaceId !== workspaceId) {
      return;
    }
    const onScreen = (yield* channels.onScreen)?.channelId;
    if (pending.before === undefined) {
      // The first list known since the open: what it shows is the baseline.
      yield* Ref.update(pendingOpen, (current) =>
        current?.id === pending.id ? { ...current, before: onScreen } : current,
      );
    } else if (onScreen !== pending.before && onScreen !== channelId) {
      yield* end(pending.id, { kind: "dropped" });
      return;
    }
    if (!list.channelIds.includes(channelId)) {
      yield* notListed(pending.id);
      return;
    }
    const taken = yield* take(pending.id);
    if (taken === undefined) {
      return;
    }
    yield* channels.select(accountId, workspaceId, channelId);
    if (taken.threadParentId !== null) {
      yield* messages.openThread(accountId, workspaceId, channelId, taken.threadParentId);
    }
    if (taken.pageBack) {
      const isStillLatest = Effect.map(
        workspaces.view,
        (view) =>
          opensAsked === taken.id &&
          view.selected?.accountId === accountId &&
          view.selected.workspaceId === workspaceId,
      );
      yield* paging.start(
        Effect.gen(function* () {
          const step = yield* pageBackTo(
            messages,
            taken.key,
            { parentMessageId: taken.threadParentId, messageId: taken.messageId },
            isStillLatest,
          ).pipe(Effect.timeoutOption(pageBackTimeout));
          if (!(yield* isStillLatest)) {
            return;
          }
          if (Option.isSome(step) && step.value === "found") {
            yield* messages.revealMessage(
              taken.key,
              taken.messageId,
              taken.threadParentId ?? undefined,
            );
          } else {
            yield* messages.revealMessage(taken.key, null);
          }
        }),
      );
    } else {
      yield* messages.revealMessage(
        taken.key,
        taken.threadParentId === null ? taken.messageId : null,
      );
    }
    yield* Deferred.succeed(taken.outcome, { kind: "opened" });
  });

  /**
   * The list on screen lacks the open's channel: loaded again, once, and
   * looked at again; a list loaded again that still lacks it ends the
   * open. A change while the load is out waits for it.
   */
  const notListed = (id: number) =>
    Effect.gen(function* () {
      const reload = yield* Ref.modify(pendingOpen, (current) =>
        current?.id !== id
          ? ([undefined, current] as const)
          : current.reload === "no"
            ? (["start", { ...current, reload: "running" }] as const)
            : ([current.reload, current] as const),
      );
      if (reload === "start") {
        yield* channels.refresh;
        yield* setReload(id, "done");
        yield* openWhenListed;
      } else if (reload === "done") {
        yield* end(id, notListedOutcome(id));
      }
    });

  /**
   * Opens `target` (see the top of this file), and answers how the open
   * ended, at most {@link openWaitMillis} later.
   */
  const open = (target: NotificationTarget) =>
    Effect.gen(function* () {
      yield* paging.stop;
      opensAsked += 1;
      const id = opensAsked;
      const outcome = yield* Deferred.make<OpenOutcome>();
      const replaced = yield* Ref.getAndSet(pendingOpen, {
        ...target,
        id,
        before: undefined,
        reload: "no",
        outcome,
      });
      if (replaced !== undefined) {
        yield* Deferred.succeed(replaced.outcome, { kind: "dropped" });
      }
      yield* workspaces.select(target.key.accountId, target.key.workspaceId);
      yield* Effect.forkIn(
        Effect.sleep(openWaitMillis).pipe(Effect.andThen(end(id, notListedOutcome(id)))),
        scope,
      );
      yield* openWhenListed;
      return yield* Deferred.await(outcome);
    });

  return { open, listChanged: openWhenListed };
});

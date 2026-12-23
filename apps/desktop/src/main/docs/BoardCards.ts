import {
  DocNotFound,
  NotSignedIn,
  WhiteboardCard,
  type WhiteboardCardState,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { readDocLink } from "@zeke/shared/docPermalinks";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { readMessageLink } from "@zeke/shared/messagePermalinks";
import { Context, Deferred, Effect, Layer, Predicate, Result, Schema, Semaphore } from "effect";
import type {
  BoardCardAnswer,
  BoardCardPartsAnswer,
  BoardCardPartsRequest,
  BoardCardsChangedEvent,
  BoardCardSource,
  BoardCardsRequest,
  BoardLink,
} from "../../whiteboardIpc.ts";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure, findSession } from "../accounts/accountSessions.ts";
import { Live } from "../live/Live.ts";
import { ServerApi, ServerUnreachable } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import {
  deckContents,
  deckOfState,
  sheetPartOf,
  slidePartOf,
  workbookContents,
  workbookOfState,
} from "@zeke/doc-format/whiteboardCardParts";
import { Docs } from "./Docs.ts";
import { validateWorkbookCalcInput, WorkbookCalc } from "./WorkbookCalc.ts";

/**
 * What the cards of the whiteboards on screen show, asked of the server for
 * the person signed in. A card's content is that person's to see, not the
 * board's, so it is kept in memory only, for one account and workspace at a
 * time: never in the cache or a log, and gone once another is selected.
 *
 * - The server's last answer is kept to show while it cannot be reached. A
 *   lock is an answer too: it replaces what was there.
 * - What the person may have lost is forgotten before the server is asked
 *   again: a doc's answer once the docs list, which holds every doc they may
 *   open, does not hold it; and every message's once channels changed, since
 *   the notice names none and the channel list lacks the public channels one
 *   may read without joining. An answer on its way at that moment is not kept.
 * - A source asked for while an answer is on its way waits for that one, so
 *   an older answer never lands on a newer one.
 * - A deck or workbook can be megabytes and is let go of once its parts are
 *   taken: one at a time, and none for a board that closed.
 */

/** The most answers kept; those asked for longest ago go first. */
const maxKept = 500;

/** The longest state read, in base64: a document at its limit, and room for one just over it. */
const maxStateLength = docMaxEncodedBytes * 2;

/** Hears that cards may show something else now, to tell the window. */
export class BoardCardsListener extends Context.Service<
  BoardCardsListener,
  { changed(event: BoardCardsChangedEvent): Effect.Effect<void> }
>()("@zeke/desktop/BoardCardsListener") {}

const encodeCard = Schema.encodeSync(WhiteboardCard);

const failed = { status: "failed" } as const;
const locked = { status: "locked" } as const;
const lockedCard = { _tag: "WhiteboardCardLocked" } as const;

const keyOf = (source: BoardCardSource) =>
  source.kind === "message"
    ? `message ${source.channelId} ${source.messageId}`
    : `${source.kind} ${source.docId}`;

const isAbout = (card: WhiteboardCard, source: BoardCardSource): boolean => {
  if (Predicate.isTagged(card, "WhiteboardCardLocked")) return true;
  if (source.kind === "message") {
    return (
      Predicate.isTagged(card, "WhiteboardMessageCard") &&
      card.channelId === source.channelId &&
      card.messageId === source.messageId
    );
  }
  return (
    Predicate.isTagged(card, "WhiteboardDocCard") &&
    card.kind === source.kind &&
    card.docId === source.docId
  );
};

const endsAccess = (failure: unknown) =>
  failure instanceof DocNotFound ||
  failure instanceof WorkspaceNotFound ||
  failure instanceof WorkspaceActionNotAllowed;

/** What `link` names when it is one of the server's at `serverAddress`, in this workspace. */
const linkOf = (
  serverAddress: string | undefined,
  workspaceId: string,
  link: string,
): BoardLink | null => {
  if (serverAddress === undefined) return null;
  const doc = readDocLink(link, serverAddress);
  if (doc !== undefined) {
    return doc.workspaceId === workspaceId ? { kind: "doc", docId: doc.docId } : null;
  }
  const message = readMessageLink(link, serverAddress);
  return message?.workspaceId === workspaceId
    ? { kind: "message", channelId: message.channelId, messageId: message.messageId }
    : null;
};

interface Asked {
  readonly source: BoardCardSource;
  readonly wait: Deferred.Deferred<BoardCardAnswer>;
}

/** Everything known of one account's workspace, dropped as a whole. */
interface Held {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly answers: Map<string, typeof WhiteboardCard.Encoded>;
  /** Each source being asked for; one forgotten meanwhile is taken out, and asked for anew. */
  readonly asking: Map<string, Asked>;
  /** The boards waiting for parts, each with what ends its waiting. */
  readonly views: Map<string, Deferred.Deferred<void>>;
  /** The docs the server listed last, whatever their kind; `null` until it has. */
  listed: ReadonlySet<string> | null;
  /** Whether a board asked for a card yet: until then nobody waits to hear of changes. */
  hasShown: boolean;
}

/** The answers' keys, as {@link keyOf} makes them. */
const isMessageKey = (key: string) => key.startsWith("message ");
const docIdOfKey = (key: string) => key.slice(key.indexOf(" ") + 1);

const makeBoardCards = (settings: { readonly serverAddress: string | undefined }) =>
  Effect.gen(function* () {
    const accounts = yield* Accounts;
    const workspaces = yield* Workspaces;
    const server = yield* ServerApi;
    const calc = yield* WorkbookCalc;
    const live = yield* Live;
    const docs = yield* Docs;
    const listener = yield* BoardCardsListener;
    const scope = yield* Effect.scope;
    const oneState = yield* Semaphore.make(1);
    let held: Held | null = null;

    const heldFor = (accountId: string, workspaceId: string) =>
      held?.accountId === accountId && held.workspaceId === workspaceId ? held : null;

    const letGo = (dropped: Held) =>
      Effect.forEach(dropped.views.values(), (left) => Deferred.succeed(left, undefined), {
        discard: true,
      });

    const selectionChanged = Effect.gen(function* () {
      const { selected } = yield* workspaces.view;
      if (selected !== null && heldFor(selected.accountId, selected.workspaceId) !== null) return;
      const dropped = held;
      held =
        selected === null
          ? null
          : {
              accountId: selected.accountId,
              workspaceId: selected.workspaceId,
              answers: new Map(),
              asking: new Map(),
              views: new Map(),
              listed: null,
              hasShown: false,
            };
      if (dropped !== null) yield* letGo(dropped);
    });

    const keep = ({ answers }: Held, key: string, card: typeof WhiteboardCard.Encoded) => {
      answers.delete(key);
      answers.set(key, card);
      for (const oldest of answers.keys()) {
        if (answers.size <= maxKept) break;
        answers.delete(oldest);
      }
    };

    /** The server's last word on `key`, for when it cannot be asked. */
    const lastAnswer = ({ answers }: Held, key: string): BoardCardAnswer => {
      const card = answers.get(key);
      return card === undefined ? failed : { status: "last", card };
    };

    /** Forgets every message: any of them may be in a channel the person lost. */
    const forgetMessages = ({ answers, asking }: Held) => {
      for (const key of answers.keys()) if (isMessageKey(key)) answers.delete(key);
      for (const key of asking.keys()) if (isMessageKey(key)) asking.delete(key);
    };

    /** Forgets everything, what is on its way too: the session or the workspace is gone. */
    const forgetAll = ({ answers, asking }: Held) => {
      answers.clear();
      asking.clear();
    };

    /** Forgets the docs `docIds` lacks. One asked for since is let answer unless it was listed before. */
    const docsListed = (of: Held, docIds: ReadonlySet<string>) => {
      const before = of.listed;
      of.listed = docIds;
      const isGone = (key: string) => !isMessageKey(key) && !docIds.has(docIdOfKey(key));
      for (const [key, card] of of.answers) {
        if (isGone(key) && !Predicate.isTagged(card, "WhiteboardCardLocked"))
          of.answers.delete(key);
      }
      for (const key of of.asking.keys()) {
        if (isGone(key) && before?.has(docIdOfKey(key)) === true) of.asking.delete(key);
      }
    };

    const checkToken = Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid);

    /** One answer for each of `asked`, asked of the server together. */
    const ask = (of: Held, asked: ReadonlyArray<Asked>) =>
      Effect.gen(function* () {
        const { accountId, workspaceId } = of;
        const sources = asked.map(({ source }) => source);
        const lookup = yield* findSession(accounts, accountId);
        if (!lookup.found) return sources.map((source) => lastAnswer(of, keyOf(source)));
        const answer = yield* server
          .whiteboardCards(lookup.session.token, workspaceId, sources)
          .pipe(Effect.result);
        if (held !== of) return sources.map(() => failed);
        if (Result.isFailure(answer)) {
          const { failure } = answer;
          yield* Effect.logWarning(
            `Loading a whiteboard's cards failed: ${describeFailure(failure)}`,
          );
          if (failure instanceof ServerUnreachable) {
            return sources.map((source) => lastAnswer(of, keyOf(source)));
          }
          for (const source of sources) of.answers.delete(keyOf(source));
          if (failure instanceof NotSignedIn || endsAccess(failure)) forgetAll(of);
          if (failure instanceof NotSignedIn) yield* checkToken;
          return endsAccess(failure)
            ? sources.map((): BoardCardAnswer => ({ status: "current", card: lockedCard }))
            : sources.map(() => failed);
        }
        const { cards } = answer.success;
        return asked.map(({ source, wait }, index): BoardCardAnswer => {
          const key = keyOf(source);
          const card = cards[index];
          if (card === undefined || cards.length !== sources.length || !isAbout(card, source)) {
            return failed;
          }
          if (of.asking.get(key)?.wait !== wait) return failed;
          const encoded = encodeCard(card);
          keep(of, key, encoded);
          return { status: "current", card: encoded };
        });
      });

    const load = ({ accountId, workspaceId, sources }: BoardCardsRequest) =>
      Effect.gen(function* () {
        const of = heldFor(accountId, workspaceId);
        if (of === null) return sources.map(() => failed);
        of.hasShown = true;
        const mine: Array<Asked> = [];
        const waits = sources.map((source) => {
          const key = keyOf(source);
          const asked = of.asking.get(key);
          if (asked !== undefined) return asked.wait;
          const mineToAsk = { source, wait: Deferred.makeUnsafe<BoardCardAnswer>() };
          of.asking.set(key, mineToAsk);
          mine.push(mineToAsk);
          return mineToAsk.wait;
        });
        const settle = (answers: ReadonlyArray<BoardCardAnswer>) =>
          Effect.forEach(
            mine,
            ({ source, wait }, index) => {
              const key = keyOf(source);
              if (of.asking.get(key)?.wait === wait) of.asking.delete(key);
              return Deferred.succeed(wait, answers[index] ?? failed);
            },
            { discard: true },
          );
        if (mine.length > 0) {
          // On its own, so a board that closes meanwhile strands no other.
          yield* Effect.forkIn(
            ask(of, mine).pipe(Effect.flatMap(settle), Effect.ensuring(settle([]))),
            scope,
          );
        }
        return yield* Effect.forEach(waits, Deferred.await);
      });

    const partsOf = (state: WhiteboardCardState, request: BoardCardPartsRequest) =>
      Effect.gen(function* () {
        const { snapshot } = state;
        if (
          state.kind !== request.kind ||
          state.docId !== request.docId ||
          state.formatVersion > newestDocFormatVersionOf(state.kind) ||
          (snapshot !== null && snapshot.length > maxStateLength)
        ) {
          return failed;
        }
        const bytes = snapshot === null ? null : new Uint8Array(Buffer.from(snapshot, "base64"));
        if (request.kind === "slides") {
          const deck = yield* Effect.try(() => deckOfState(bytes));
          return {
            status: "done",
            parts: request.parts.map((part) => slidePartOf(deck, part)),
            contents: deckContents(deck),
          } as const;
        }
        const inputs = yield* Effect.try(() => workbookOfState(bytes));
        const valid = inputs.sheets.length === 0 ? null : validateWorkbookCalcInput(inputs);
        if (valid?.ok === false) return failed;
        const workbook = valid === null ? inputs : yield* calc.evaluate(valid.value);
        return {
          status: "done",
          parts: request.parts.map((part) => sheetPartOf(workbook, part)),
          contents: workbookContents(workbook),
        } as const;
      }).pipe(
        Effect.catch(() =>
          // Neither the reader's words nor the engine's: they may quote a cell.
          Effect.logWarning("A whiteboard card's document could not be read.").pipe(
            Effect.as(failed),
          ),
        ),
      );

    const loadParts = (request: BoardCardPartsRequest): Effect.Effect<BoardCardPartsAnswer> =>
      Effect.gen(function* () {
        const { accountId, workspaceId, viewId, kind, docId } = request;
        const of = heldFor(accountId, workspaceId);
        if (of === null) return failed;
        let left = of.views.get(viewId);
        if (left === undefined) {
          left = Deferred.makeUnsafe<void>();
          of.views.set(viewId, left);
        }
        const read = Effect.gen(function* () {
          const lookup = yield* findSession(accounts, accountId);
          if (!lookup.found) return failed;
          const state = yield* server
            .whiteboardCardState(lookup.session.token, workspaceId, kind, docId)
            .pipe(Effect.result);
          if (held !== of) return failed;
          if (Result.isSuccess(state)) return yield* partsOf(state.success, request);
          yield* Effect.logWarning(
            `Loading a whiteboard card's document failed: ${describeFailure(state.failure)}`,
          );
          const key = keyOf({ kind, docId });
          // An answer on its way was read before this: it must not undo it.
          if (state.failure instanceof DocNotFound) of.asking.delete(key);
          else if (state.failure instanceof NotSignedIn || endsAccess(state.failure)) forgetAll(of);
          if (state.failure instanceof NotSignedIn) yield* checkToken;
          if (!endsAccess(state.failure)) return failed;
          keep(of, key, lockedCard);
          return locked;
        });
        return yield* Effect.raceFirst(
          read.pipe(Semaphore.withPermit(oneState)),
          Deferred.await(left).pipe(Effect.as(failed)),
        );
      });

    const leave = (viewId: string) =>
      Effect.suspend(() => {
        const left = held?.views.get(viewId);
        held?.views.delete(viewId);
        return left === undefined ? Effect.void : Deferred.succeed(left, undefined);
      }).pipe(Effect.asVoid);

    /** The channels a notice says something of; `null` for all, none for other notices. */
    const channelsOf = (
      notice: Parameters<Parameters<(typeof live)["followNotices"]>[0]>[0]["notice"],
    ): ReadonlyArray<string> | null => {
      if (notice === "caught-up" || Predicate.isTagged(notice, "ChannelsChanged")) return null;
      return Predicate.isTagged(notice, "MessagesChanged") && notice.reactionOnly !== true
        ? [notice.channelId]
        : [];
    };

    yield* workspaces.follow(selectionChanged);
    yield* live.followNotices(({ accountId, workspaceId, notice }) =>
      Effect.suspend(() => {
        const of = heldFor(accountId, workspaceId);
        if (of === null || !of.hasShown) return Effect.void;
        const channelIds = channelsOf(notice);
        if (channelIds === null) forgetMessages(of);
        return channelIds?.length === 0
          ? Effect.void
          : listener.changed({ accountId, workspaceId, channelIds });
      }),
    );
    yield* selectionChanged;
    yield* docs.follow(({ accountId, workspaceId, docIds }) =>
      Effect.sync(() => {
        const of = heldFor(accountId, workspaceId);
        if (of !== null) docsListed(of, docIds);
      }),
    );

    return BoardCards.of({
      load,
      loadParts,
      leave,
      readLink: (workspaceId, link) =>
        Effect.sync(() => linkOf(settings.serverAddress, workspaceId, link)),
    });
  });

export class BoardCards extends Context.Service<
  BoardCards,
  {
    /** What each source shows the account's person now, in order. */
    load(request: BoardCardsRequest): Effect.Effect<ReadonlyArray<BoardCardAnswer>>;
    /** Parts of one deck or workbook, calculated. */
    loadParts(request: BoardCardPartsRequest): Effect.Effect<BoardCardPartsAnswer>;
    /** Ends what the board `viewId` waits for. */
    leave(viewId: string): Effect.Effect<void>;
    /** What `link` names when it is this server's, in this workspace; it says nothing of who may open it. */
    readLink(workspaceId: string, link: string): Effect.Effect<BoardLink | null>;
  }
>()("@zeke/desktop/BoardCards") {
  static readonly layer = (settings: { readonly serverAddress: string | undefined }) =>
    Layer.effect(BoardCards, makeBoardCards(settings));
}

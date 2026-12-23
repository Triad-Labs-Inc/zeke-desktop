import { Schema } from "effect";
import { Buffer } from "node:buffer";
import { type FakeServer, json, notFound, requestUrl } from "./accountsFakes.ts";
import { type CardEncoded, cardKey } from "./boardCardFixtures.ts";

/**
 * The whiteboard card routes on the fake server: each target answers what
 * `cards` holds under its key for whoever asks, and the one locked card
 * otherwise, as the real routes do (`whiteboardCardRoutes.ts`).
 */

const Text = Schema.optionalKey(Schema.String);
const decodeTargets = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      targets: Schema.Array(
        Schema.Struct({ kind: Schema.String, docId: Text, channelId: Text, messageId: Text }),
      ),
    }),
  ),
);

export const installBoardCardRoutes = (server: FakeServer) => {
  const routes = {
    cards: new Map<string, CardEncoded>(),
    /** Each deck's or workbook's state, by its card key. */
    states: new Map<string, Uint8Array | null>(),
    formatVersion: 1,
    /** Whether whoever asks is still in the workspace, before the app has heard otherwise. */
    isMember: true,
    /** The targets of each request, in order. */
    asked: [] as Array<ReadonlyArray<string>>,
    statesAsked: [] as Array<string>,
    /** How many states are being read right now, and the most at once. */
    reading: 0,
    mostAtOnce: 0,
    aborted: 0,
    /** Holds each state's answer until it settles. */
    holdStates: undefined as Promise<void> | undefined,
    add: (card: CardEncoded) => {
      if ("kind" in card) routes.cards.set(cardKey(card), card);
      else if ("messageId" in card) routes.cards.set(cardKey({ ...card, kind: "message" }), card);
      return card;
    },
  };
  const before = server.answer;
  server.answer = async (input, init) => {
    const { pathname } = requestUrl(input);
    const match = /^\/api\/workspaces\/[^/]+\/whiteboard-cards(?:\/([^/]+)\/([^/]+))?$/.exec(
      pathname,
    );
    // Whoever may not ask at all is answered as by every other route.
    if (match === null || server.mode !== "up") return before(input, init);
    const bearer = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(({ id }) => pathname.includes(id));
    if (!routes.isMember || workspace?.roles.has(user.id) !== true) {
      return notFound("WorkspaceNotFound");
    }
    const [, kind, docId] = match;
    if (kind === undefined || docId === undefined) {
      const { targets } = decodeTargets(typeof init?.body === "string" ? init.body : "");
      routes.asked.push(targets.map(cardKey));
      return json(200, {
        _tag: "WhiteboardCardList",
        cards: targets.map(
          (target) => routes.cards.get(cardKey(target)) ?? { _tag: "WhiteboardCardLocked" },
        ),
      });
    }
    const key = cardKey({ kind, docId });
    routes.statesAsked.push(key);
    routes.reading += 1;
    routes.mostAtOnce = Math.max(routes.mostAtOnce, routes.reading);
    init?.signal?.addEventListener("abort", () => {
      routes.aborted += 1;
    });
    await routes.holdStates;
    routes.reading -= 1;
    const state = routes.states.get(key);
    if (state === undefined) return notFound("DocNotFound");
    return json(200, {
      _tag: "WhiteboardCardState",
      kind,
      docId,
      formatVersion: routes.formatVersion,
      snapshot: state === null ? null : Buffer.from(state).toString("base64"),
    });
  };
  return routes;
};

export type BoardCardRoutes = ReturnType<typeof installBoardCardRoutes>;

import * as Y from "yjs";
import type { SpaceCallMade, SpaceOpsAnswer, SpaceTakenBack } from "../src/spaceAgentCalls.ts";
import type { AgentTitleChange } from "../src/agentTitle.ts";
import type { SpaceAgentCopies } from "../src/spaceRunSteps.ts";
import { docUpdateClientIds } from "../src/studioDocEditors.ts";

interface Kind<Changes extends { readonly title: AgentTitleChange | null }, Mark> {
  readonly apply: (
    state: { readonly title: string; readonly update: Uint8Array },
    ops: ReadonlyArray<unknown>,
    title: string | undefined,
    seen: { readonly title: string | null; readonly parts: ReadonlyMap<string, string> },
  ) => SpaceOpsAnswer<Changes>;
  /** Every part's mark: the agent read all of it. */
  readonly marks: (update: Uint8Array) => ReadonlyMap<string, string>;
  readonly takeBack: (
    state: { readonly title: string; readonly update: Uint8Array },
    calls: ReadonlyArray<SpaceCallMade<Changes>>,
    copies: SpaceAgentCopies,
  ) => SpaceTakenBack<Mark>;
}

/** A Space's doc: the room's copy of it, each person's own, and the runs of agents. */
export const spaceDoc = <Changes extends { readonly title: AgentTitleChange | null }, Mark>(
  kind: Kind<Changes, Mark>,
  start: Uint8Array,
  title = "Plan",
) => {
  const room = new Y.Doc();
  Y.applyUpdate(room, start);
  const state = { title };
  const now = () => ({ title: state.title, update: Y.encodeStateAsUpdate(room) });
  const undone = new Set<number>();
  const open = () => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(room));
    return ydoc;
  };
  const sync = (...copies: ReadonlyArray<Y.Doc>) => {
    for (const ydoc of copies) Y.applyUpdate(room, Y.encodeStateAsUpdate(ydoc));
    for (const ydoc of copies) Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(room));
  };
  /** Jonah, who sees the doc as it is, changes it; answers with whose copy did. */
  const jonah = (change: (mine: Y.Doc) => void) => {
    const mine = open();
    mine.transact(() => change(mine));
    sync(mine);
    return mine.clientID;
  };
  const ask = (ops: ReadonlyArray<unknown>, next?: string) =>
    kind.apply(now(), ops, next, { title: state.title, parts: kind.marks(now().update) });
  const run = () => {
    const calls: Array<SpaceCallMade<Changes>> = [];
    const own = new Set<number>();
    const agent = (ops: ReadonlyArray<unknown>, next?: string): Changes => {
      const answer = ask(ops, next);
      if (!answer.ok) throw new Error(JSON.stringify(answer.problems));
      if (answer.change !== null) {
        Y.applyUpdate(room, answer.change);
        for (const client of docUpdateClientIds(answer.change)) own.add(client);
      }
      state.title = answer.changes.title?.after ?? state.title;
      // As the room and Postgres keep it.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what was just written
      const changes = JSON.parse(JSON.stringify(answer.changes)) as Changes;
      calls.push({ changes, stateVector: Y.decodeStateVector(answer.stateVector) });
      return answer.changes;
    };
    const takeBack = (made: ReadonlyArray<SpaceCallMade<Changes>> = calls) => {
      const back = kind.takeBack(now(), made, { own, undone });
      return {
        ...back,
        put: () => {
          if (back.change !== null) {
            Y.applyUpdate(room, back.change);
            for (const client of docUpdateClientIds(back.change)) undone.add(client);
          }
          for (const client of own) undone.add(client);
          state.title = back.title;
          return back;
        },
      };
    };
    return { agent, takeBack, calls, changes: () => calls.map((call) => call.changes) };
  };
  return { state, now, open, sync, jonah, ask, run };
};

/** The calls of a run whose state vectors the room forgot. */
export const forgotten = <Changes>(calls: ReadonlyArray<SpaceCallMade<Changes>>) =>
  calls.map((call) => ({ ...call, stateVector: null }));

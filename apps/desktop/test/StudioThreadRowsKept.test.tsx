// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { Fragment } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  StudioThreadTree,
  type StudioTreePlace,
} from "../src/renderer/components/studio/studio-thread-tree.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import {
  resetStudioThreadFoldsForTests,
  setStudioThreadFold,
} from "../src/renderer/lib/studioThreadFolds.ts";
import {
  asksPerson,
  completed,
  fakeRun,
  type FakeThread,
  fakeThread,
  pausedBetween,
} from "./studioThreadFixtures.ts";

/**
 * Rows of the Threads pane skip a redraw when nothing they draw changed
 * (`looksTheSame`). After every random change, the rows that were kept must
 * read as rows drawn from nothing.
 */

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  resetStudioThreadFoldsForTests();
  vi.useRealTimers();
});

/** The same numbers from 0 up to 1 every time (mulberry32). */
const makeRandom = (seed: number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
};

const queued = { activeRunStatus: "queued" } as const;

const states: ReadonlyArray<Partial<FakeThread>> = [
  {},
  completed,
  asksPerson,
  {
    lastRunStatus: "completed",
    mail: { ...pausedBetween.mail, awaitsThread: true, hasPausedMessage: false },
  },
  pausedBetween,
  { lastRunStatus: "failed" },
  { lastRunStatus: "interrupted" },
  {
    lastRunStatus: "interrupted",
    mail: { ...pausedBetween.mail, hasPending: true, hasPausedMessage: false },
  },
  { lastRunStatus: "cancelled" },
  queued,
  { activeRunStatus: "starting" },
  { activeRunStatus: "running" },
  { activeRunStatus: "cancelling" },
  { activeRunStatus: "waiting_approval", pendingApprovalCount: 1 },
  { activeRunStatus: "waiting_approval", pendingApprovalCount: 2 },
];

interface World {
  readonly threads: Array<FakeThread>;
  readonly heldMail: Map<string, number>;
  readonly waits: Map<string, "slot" | "folder">;
  /** Threads that wait for the person to say whether they may go on writing to another. */
  readonly paused: Set<string>;
  readonly away: Set<string>;
  open: string;
}

const count = 6;
const idOf = (index: number) => `T${index}`;

const changeOnce = (world: World, random: () => number): void => {
  const below = (limit: number) => Math.floor(random() * limit);
  const index = below(count);
  const id = idOf(index);
  const thread = world.threads[index];
  if (thread === undefined) return;
  switch (below(11)) {
    case 0:
    case 1:
    case 2: {
      const { parent, started, chat } = thread;
      world.threads[index] = {
        id,
        root: index === 0 ? null : idOf(0),
        ...(parent === undefined ? {} : { parent }),
        ...(started === undefined ? {} : { started }),
        ...(chat === undefined ? {} : { chat }),
        ...states[below(states.length)],
      };
      break;
    }
    case 3:
    case 4:
    case 5: {
      // Half the time handed to the thread above, so what the ones further up count stays the same.
      const above = random() < 0.5 ? thread.parent : undefined;
      const held = world.heldMail.get(id) ?? 0;
      world.heldMail.set(id, above === undefined ? 1 - held : (world.heldMail.get(above) ?? 0));
      if (above !== undefined) world.heldMail.set(above, held);
      break;
    }
    case 6: {
      const wait = [undefined, "slot", "folder"] as const;
      const next = wait[below(3)];
      if (next === undefined) world.waits.delete(id);
      else world.waits.set(id, next);
      break;
    }
    case 7:
      if (index > 0) world.threads[index] = { ...thread, parent: idOf(below(index)) };
      break;
    case 8:
      if (index > 0 && !world.away.delete(id)) world.away.add(id);
      break;
    case 9:
      if (!world.paused.delete(id)) world.paused.add(id);
      break;
    default:
      if (random() < 0.5) world.open = id;
      else world.threads[index] = { ...thread, chat: { title: `${id} ${below(3)}` } };
  }
  if (world.away.has(world.open)) world.open = idOf(0);
};

/** Threads that did not change keep their summary, as they do in the app. */
const makeShow = () => {
  const made = new Map<FakeThread, ReturnType<typeof fakeThread>>();
  return (world: World) => {
    const present = world.threads.filter((thread) => !world.away.has(thread.id));
    studioStore.setState({
      activeView: "chats",
      selectedChatId: world.open,
      chats: present.map((thread) => {
        const summary = made.get(thread) ?? fakeThread(thread);
        made.set(thread, summary);
        return summary;
      }),
      heldMailByChat: Object.fromEntries(world.heldMail),
      activeRuns: present.flatMap(({ id, activeRunStatus }) =>
        activeRunStatus == null ? [] : [fakeRun(id, activeRunStatus)],
      ),
      pausedTalks: [...world.paused].map((id) => ({
        kind: "pair" as const,
        threads: [
          { chatId: id, title: id },
          { chatId: "elsewhere", title: "Elsewhere" },
        ],
        waiting: 1,
      })),
      runWaits: Object.fromEntries([...world.waits].map(([id, wait]) => [`run-${id}`, wait])),
    });
  };
};

/** What is drawn, line by line: every element with its attributes, and every text. */
const drawing = (container: HTMLElement): string => {
  const lines: Array<string> = [];
  const walker = document.createTreeWalker(container);
  for (let at = walker.nextNode(); at !== null; at = walker.nextNode()) {
    if (at instanceof Element) {
      const attributes = [...at.attributes]
        // React numbers the ids of every drawing anew.
        .filter(({ name }) => name !== "id" && name !== "aria-describedby")
        .map(({ name, value }) => `${name}="${value}"`)
        .toSorted();
      lines.push([at.tagName, ...attributes].join(" "));
    } else {
      lines.push(at.textContent ?? "");
    }
  }
  return lines.join("\n");
};

const tree = () => {
  const placeRef: { current: StudioTreePlace | null } = { current: null };
  return <StudioThreadTree placeRef={placeRef} />;
};

/** Draws the tree once for good, and says how it reads beside one drawn from nothing. */
const watch = (world: World) => {
  const show = makeShow();
  show(world);
  const kept = render(tree());
  const fresh = render(tree());
  let drawings = 0;
  return (change?: () => void) => {
    act(() => {
      show(world);
      change?.();
    });
    drawings += 1;
    fresh.rerender(<Fragment key={drawings}>{tree()}</Fragment>);
    return { kept: drawing(kept.container), fresh: drawing(fresh.container) };
  };
};

const newWorld = (threads: Array<FakeThread>): World => ({
  threads,
  heldMail: new Map(),
  waits: new Map(),
  paused: new Set(),
  away: new Set(),
  open: idOf(0),
});

describe("rows kept from one change to the next", () => {
  it("read as freshly drawn ones, over 600 random changes", { timeout: 30_000 }, () => {
    vi.useFakeTimers();
    const random = makeRandom(20);
    const world = newWorld(
      Array.from({ length: count }, (_, index) => ({
        id: idOf(index),
        started: index,
        ...(index === 0 ? {} : { parent: idOf(Math.floor((index - 1) / 2)), root: idOf(0) }),
      })),
    );
    const draw = watch(world);
    let drawn = 0;
    for (let step = 0; step < 600; step += 1) {
      const changes = 1 + Math.floor(random() * 3);
      for (let change = 0; change < changes; change += 1) changeOnce(world, random);
      const { kept, fresh } = draw(() => {
        if (random() < 0.1) {
          setStudioThreadFold("pane_done", idOf(Math.floor(random() * count)), random() < 0.7);
        }
      });
      expect(kept, `step ${step}`).toBe(fresh);
      if (fresh !== "") drawn += 1;
    }
    // The tree showed nearly all along, so this compared something.
    expect(drawn).toBeGreaterThan(500);
  });

  // Every way one thread can change under another, so that no part of `looksTheSame` is left to luck.
  it("read as freshly drawn ones after any one change inside a thread", { timeout: 30_000 }, () => {
    vi.useFakeTimers();
    const ways: ReadonlyArray<{
      readonly state: Partial<FakeThread>;
      readonly wait?: "slot" | "folder";
      /** Messages held by the thread above, and by the one inside it. */
      readonly held?: readonly [number, number];
      readonly paused?: boolean;
    }> = [
      ...states.map((state) => ({ state })),
      { state: queued, wait: "slot" },
      { state: queued, wait: "folder" },
      { state: completed, held: [0, 1] },
      { state: completed, held: [1, 0] },
      { state: completed, paused: true },
    ];
    const main: FakeThread = { id: idOf(0), ...completed };
    const above: FakeThread = { id: idOf(1), parent: idOf(0), ...completed };
    const world = newWorld([main, above]);
    const draw = watch(world);
    const inners = new Map<Partial<FakeThread>, FakeThread>();
    const put = (index: number) => {
      const way = ways[index];
      if (way === undefined) throw new Error(`No way ${index}`);
      // One thread for each state, so that only what it waits for changes between two of them.
      const inner = inners.get(way.state) ?? {
        id: idOf(2),
        parent: idOf(1),
        root: idOf(0),
        ...way.state,
      };
      inners.set(way.state, inner);
      world.threads[2] = inner;
      world.heldMail.set(idOf(1), way.held?.[0] ?? 0);
      world.heldMail.set(idOf(2), way.held?.[1] ?? 0);
      if (way.paused === true) world.paused.add(idOf(2));
      else world.paused.delete(idOf(2));
      if (way.wait === undefined) world.waits.delete(idOf(2));
      else world.waits.set(idOf(2), way.wait);
      const { kept, fresh } = draw();
      expect(kept, `step to ${index}`).toBe(fresh);
    };
    for (let from = 0; from < ways.length; from += 1) {
      for (let to = from + 1; to < ways.length; to += 1) {
        put(from);
        put(to);
      }
    }
  });
});

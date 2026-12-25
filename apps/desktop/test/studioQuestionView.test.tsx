// @vitest-environment jsdom
import type { StudioRun, StudioThreadMessage } from "@zeke/shared";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  forgetQuestionDraft,
  keepQuestionDraft,
  keepQuestionDraftsOf,
  keepQuestionDraftsTo,
  readQuestionDraft,
} from "../src/renderer/lib/studioQuestionDrafts.ts";
import {
  studioQuestionClosedBy,
  studioQuestionsInside,
  studioQuestionTitle,
} from "../src/renderer/lib/studioQuestionView.ts";
import type { StudioChatSummary } from "../src/studioIpc.ts";

afterEach(() => {
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

const ada = { accountId: "ada", workspaceId: "one" };

describe("answers kept until they are sent", () => {
  it("belong to one question of one account and workspace", () => {
    const places = [ada, { ...ada, workspaceId: "two" }, { ...ada, accountId: "bo" }];
    places.forEach((scope, index) => keepQuestionDraft(scope, "q", index));
    keepQuestionDraft(ada, "r", "r");
    expect(places.map((scope) => readQuestionDraft(scope, "q"))).toEqual([0, 1, 2]);

    keepQuestionDraftsTo(ada, new Set(["r"]));
    expect(places.map((scope) => readQuestionDraft(scope, "q"))).toEqual([undefined, 1, 2]);
    expect(readQuestionDraft(ada, "r")).toBe("r");
    forgetQuestionDraft(ada, "r");
    expect(readQuestionDraft(ada, "r")).toBeUndefined();
  });

  it("go with an account that signs out, and nothing else does", () => {
    window.sessionStorage.setItem("something else", "stays");
    keepQuestionDraft(ada, "q", 1);
    keepQuestionDraft({ ...ada, accountId: "bo" }, "q", 2);
    keepQuestionDraftsOf(["bo"]);
    expect(readQuestionDraft(ada, "q")).toBeUndefined();
    expect(readQuestionDraft({ ...ada, accountId: "bo" }, "q")).toBe(2);
    expect(window.sessionStorage.getItem("something else")).toBe("stays");
  });

  it("are only lost when the window's storage is full or damaged", () => {
    keepQuestionDraft(ada, "q", 1);
    const [key] = Object.keys(window.sessionStorage);
    window.sessionStorage.setItem(key!, "{half");
    expect(readQuestionDraft(ada, "q")).toBeUndefined();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Full");
    });
    expect(() => keepQuestionDraft(ada, "q", 2)).not.toThrow();
  });
});

const run = (runId: string, more: Partial<StudioRun> = {}) =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- all that is read of a run here
  ({
    runId,
    origin: "studio",
    status: "completed",
    errorCode: null,
    recoveryOfRunId: null,
    createdAt: "2026-01-01T00:02:00.000Z",
    ...more,
  }) as StudioRun;

const closedBy = (...runs: ReadonlyArray<StudioRun>) =>
  studioQuestionClosedBy({ fromRunId: "asked", createdAt: "2026-01-01T00:01:00.000Z" }, runs);

it("a question closes by what came first after its thread asked", () => {
  const asked = run("asked");
  const mail = run("mail", { origin: "delegation" });
  const stop = { status: "cancelled", errorCode: "user_stop" } as const;
  expect(closedBy(run("before", stop), asked)).toBeNull();
  expect(closedBy(run("asked", stop), run("next"))).toBe("stopped");
  // Settled, or a tool that let go: nobody pressed Stop.
  expect(closedBy(run("asked", { status: "cancelled", errorCode: "chat_archived" }))).toBeNull();
  expect(closedBy(asked, run("again", { recoveryOfRunId: "asked" }))).toBeNull();
  // Written before the thread asked, though it ran after.
  const queued = run("queued", { createdAt: "2026-01-01T00:00:00.000Z" });
  expect(closedBy(asked, queued)).toBeNull();
  expect(closedBy(asked, { ...queued, ...stop })).toBe("stopped");
  expect(closedBy(asked, mail, run("next"))).toBe("went_on");
  expect(closedBy(asked, { ...mail, ...stop }, run("next"))).toBe("stopped");
  expect(closedBy(asked, run("next", stop))).toBe("went_on");
  expect(closedBy(run("next"))).toBeNull();
});

const question = (id: string, fromChatId: string | null): StudioThreadMessage => ({
  id,
  fromChatId,
  fromLabel: "",
  fromRunId: null,
  toChatId: null,
  kind: "question",
  body: "",
  payload: null,
  inReplyTo: null,
  state: "pending",
  createdAt: "2026-01-01T00:00:00.000Z",
  deliveredRunId: null,
  deliveredAt: null,
});

const thread = (chatId: string, title: string, rootChatId: string | null) =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- all that is read of a thread here
  ({ chat: { ...topLevelStudioChatPlace, chatId, title, rootChatId } }) as StudioChatSummary;

it("a main thread tells of the questions inside it at any depth, and of no others", () => {
  const chats = [
    thread("main", "Main", null),
    thread("inner", "Inner", "main"),
    thread("deep", " ", "main"),
    thread("other", "Other", "elsewhere"),
  ];
  const questions = [
    question("1", "deep"),
    question("2", "inner"),
    question("3", "main"),
    question("4", "other"),
    question("5", "deep"),
    question("6", "gone"),
    question("7", null),
  ];
  const told = studioQuestionsInside("main", questions, chats);
  expect(told.map(({ title, questions: asked }) => [title, asked.map(({ id }) => id)])).toEqual([
    ["New conversation", ["1", "5"]],
    ["Inner", ["2"]],
  ]);
  expect(studioQuestionsInside("inner", questions, chats)).toEqual([]);
});

it("a question without a layout still has a title, or none", () => {
  expect(studioQuestionTitle({ payload: { ui: { version: 99, label: "Which one?" } } })).toBe(
    "Which one?",
  );
  expect(studioQuestionTitle({ payload: null })).toBe("");
});

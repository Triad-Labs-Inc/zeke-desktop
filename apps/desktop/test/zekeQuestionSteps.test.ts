import type { StudioActivityItem, ZekeToolResponse } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import { makeZekeToolActivities } from "../src/runner/zekeToolActivity.ts";

/** The titles one call's step has, as it starts and once it ended. */
const titlesOf = (
  tool: string,
  args: Readonly<Record<string, unknown>>,
  response: ZekeToolResponse,
  nameOf: (tool: string) => string = (name) => name,
): ReadonlyArray<string> => {
  const activities = makeZekeToolActivities("own");
  const step = (status: StudioActivityItem["status"]): string => {
    const item: StudioActivityItem = {
      id: "call",
      kind: "tool",
      title: nameOf(tool),
      detail: JSON.stringify(args),
      status,
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: null,
    };
    const described = activities.describe(item, { name: nameOf(tool), input: args });
    // Zeke's reason, not the arguments a harness repeats there.
    expect(described.detail).toBe(status === "failed" && !response.ok ? response.message : null);
    return described.title;
  };
  const first = step("running");
  activities.answered(tool, args, response, 0);
  return [first, step(response.ok ? "completed" : "failed")];
};
const done = (data: unknown): ZekeToolResponse => ({ ok: true, data });
const askedBy = { id: "c", title: "Check the claims" };

describe("the steps about questions", () => {
  it.each([
    ["Claude Code", (tool: string) => `mcp__studio_documents__${tool}`],
    ["OpenCode", (tool: string) => `studio_documents_${tool}`],
    ["Codex and Pi", (tool: string) => tool],
    ["Antigravity", (tool: string) => `mcp(studio_documents/${tool})`],
  ])("read plainly for %s", (_harness, nameOf) => {
    const asked = done({ asked: { who: "person" } });
    expect(titlesOf("zeke_ask_user", { question: "Who?" }, asked, nameOf)).toEqual([
      "Asked you a question",
      "Asked you a question",
    ]);
  });

  it("say that a repo was asked about, or looked up", () => {
    const asked = done({ asked: { who: "person" } });
    expect(titlesOf("zeke_ask_user", { about: "repository" }, asked)[1]).toBe(
      "Asked you which repo this is for",
    );
    expect(titlesOf("zeke_list_repositories", {}, done({ linked: [] }))[1]).toBe(
      "Looked at linked repos",
    );
  });

  it("say who was asked, answered or passed on", () => {
    const parent = done({ asked: { who: "thread_above", title: "Launch page" } });
    expect(titlesOf("zeke_ask_user", { question: "Who?" }, parent)[1]).toBe("Asked Launch page");
    const args = { questionId: "q" };
    expect(titlesOf("zeke_answer_question", args, done({ askedBy }))).toEqual([
      "Answered another thread",
      "Answered Check the claims",
    ]);
    expect(titlesOf("zeke_pass_question_to_person", args, done({ askedBy }))[1]).toBe(
      "Passed you a question from Check the claims",
    );
    const refused = { ok: false, error: "invalid_payload", message: "No" } as const;
    expect(titlesOf("zeke_ask_user", {}, refused)[1]).toBe("Tried to ask you a question");
  });
});

describe("the step of a message to another thread", () => {
  it("names the thread, and claims nothing when it was refused", () => {
    const args = { thread: "an-id", message: "Leave it alone." };
    const sent = done({ messageId: "m", thread: { id: "an-id", title: "Website refresh" } });
    expect(titlesOf("zeke_send_message", args, sent)).toEqual([
      "Wrote to another thread",
      "Wrote to Website refresh",
    ]);
    const refused = { ok: false, error: "not_allowed", message: "No" } as const;
    expect(titlesOf("zeke_send_message", args, refused)[1]).toBe(
      "Tried to write to another thread",
    );
  });
});

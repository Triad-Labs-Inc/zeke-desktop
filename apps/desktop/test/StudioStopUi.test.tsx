// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { StudioScope } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type { StudioChatPage, StudioStopThreadResult } from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import {
  completed,
  fakeRun,
  type FakeThread,
  fakeThread,
  running,
} from "./studioThreadFixtures.ts";

const scope: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };

/** Studio with "main" open, and what is inside it. */
const mount = async (
  main: Partial<FakeThread>,
  inside: ReadonlyArray<FakeThread>,
  answer: StudioStopThreadResult = { stopped: true, stoppedInside: 0 },
) => {
  const chats = [{ id: "main", ...main }, ...inside].map(fakeThread);
  const activeRuns = main.activeRunStatus === "running" ? [fakeRun("main")] : [];
  const page: StudioChatPage = {
    scope,
    chatId: "main",
    chatRevision: 1,
    chat: chats[0]!.chat,
    messages: [],
    runs: activeRuns,
    approvals: [],
    activities: {},
    handoffReceipts: {},
  };
  const zeke = stubZeke({
    studioSnapshot: { ...emptyStudioSnapshot(scope), scopeRevision: 1, chats, activeRuns },
    studioHandlers: {
      getStudioChatPage: () => Promise.resolve({ ok: true, data: page }),
      stopStudioThread: () => Promise.resolve({ ok: true, data: answer }),
    },
  });
  render(<StudioPage />);
  act(() => {
    studioStore.getState().actions.setScope(scope);
    studioStore.getState().actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  await act(async () => {
    await studioStore.getState().actions.selectChat("main");
  });
  await screen.findByRole("textbox", { name: "Message Studio" });
  return zeke;
};
const stopButton = () => screen.queryByRole("button", { name: /^Stop/u });

installDialogShims();
const unmount = () => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  window.localStorage.clear();
};
afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
});

describe("Stop in the message box", () => {
  const children: ReadonlyArray<FakeThread> = [
    { id: "one", parent: "main", ...running },
    { id: "two", parent: "one", root: "main", ...running },
    { id: "ready", parent: "main", ...completed },
  ];

  it("stops the thread with everything inside it, and says how much that was", async () => {
    const zeke = await mount(running, children, { stopped: true, stoppedInside: 2 });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Stop task and 2 threads inside" }));
    expect(zeke.studioCalls.filter(({ name }) => name === "stopStudioThread")).toHaveLength(1);
    const words = await screen.findByText("Stopped this thread and 2 threads inside it.");
    expect(words.getAttribute("role")).toBe("status");

    // It is about what just happened, so it goes with the next message.
    await user.type(screen.getByRole("textbox", { name: "Message Studio" }), "Again");
    // Right after Stop nothing can be sent, or a slip of the finger would start it again.
    const queue = screen.getByRole<HTMLButtonElement>("button", { name: "Queue message" });
    await waitFor(() => expect(queue.disabled).toBe(false));
    await user.click(queue);
    await waitFor(() => expect(screen.queryByText(/^Stopped this thread/u)).toBeNull());
  });

  it("names the task that was shown, and says so when that had ended already", async () => {
    const zeke = await mount(running, children, { stopped: false, stoppedInside: 2 });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Stop task and 2 threads inside" }));
    const [call] = zeke.studioCalls.filter(({ name }) => name === "stopStudioThread");
    expect(call?.args[0]).toEqual({
      chatId: "main",
      seen: { runId: "run-main", withInside: true },
      expectedScope: scope,
    });
    expect(await screen.findByText("Stopped 2 threads inside.")).toBeTruthy();
    expect(
      screen.getByText("That task had already ended. Nothing that came after it was stopped."),
    ).toBeTruthy();
  });

  it("is there while only threads inside are at work, beside Send", async () => {
    const zeke = await mount(completed, children, { stopped: false, stoppedInside: 2 });
    const user = userEvent.setup();
    expect(screen.getByRole("button", { name: "Send message" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Stop 2 threads inside" }));
    expect(await screen.findByText("Stopped 2 threads inside.")).toBeTruthy();
    // Aimed at no task, so there is none to have missed.
    const [call] = zeke.studioCalls.filter(({ name }) => name === "stopStudioThread");
    expect(call?.args[0]).toEqual({ chatId: "main", expectedScope: scope });
    expect(screen.queryByText(/had already ended/u)).toBeNull();
  });

  it("counts a thread inside that waits for an approval", async () => {
    await mount(completed, [
      { id: "asks", parent: "main", activeRunStatus: "waiting_approval", pendingApprovalCount: 1 },
    ]);
    expect(stopButton()?.getAttribute("aria-label")).toBe("Stop 1 thread inside");
  });

  it("is not there when nothing is at work, nor counts threads that rest", async () => {
    await mount(completed, [{ id: "ready", parent: "main", ...completed }]);
    expect(stopButton()).toBeNull();
    unmount();
    await mount(running, [{ id: "ready", parent: "main", ...completed }]);
    expect(stopButton()?.getAttribute("aria-label")).toBe("Stop task");
  });
});

// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  accounts,
  boxOf,
  channelsFor,
  compilersId,
  design,
  engineId,
  holds,
  like,
  linus,
  live,
  members,
  messagesFor,
  openThread,
  plan,
  threadBox,
  updateReady,
  workspacesFor,
} from "./draftsTestWindow.tsx";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * What is typed in a message box and not sent, in the window: where it is
 * kept, what it is never mixed up with, and what a restart asks.
 */

installDialogShims();
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const start = (options: Parameters<typeof stubZeke>[0] = {}) =>
  stubZeke({
    view: accounts,
    workspaces: workspacesFor(),
    channels: channelsFor(),
    members,
    live,
    messages: messagesFor(),
    ...options,
  });

const restarts = (zeke: ReturnType<typeof stubZeke>) =>
  zeke.updateCalls.filter(({ name }) => name === "installUpdate").length;

describe("text typed and not sent", () => {
  it("stays with its workspace, also for a channel of the same id in another", async () => {
    const zeke = start();
    const user = userEvent.setup();
    render(<App />);
    await user.type(await boxOf("#general"), "For the engine");
    const show = (workspaceId: string) =>
      act(() => {
        zeke.pushWorkspaces(workspacesFor(adaAccount.id, workspaceId));
        zeke.pushChannels(channelsFor(undefined, adaAccount.id, workspaceId));
        zeke.pushMessages(messagesFor(undefined, adaAccount.id, workspaceId));
      });
    show(compilersId);
    await holds(() => boxOf("#general"), "");
    show(engineId);
    await holds(() => boxOf("#general"), "For the engine");
    expect(zeke.messageCalls.filter(({ name }) => name === "sendMessage")).toEqual([]);
  });

  it("stays apart in a channel's box and in the box of a thread of it", async () => {
    const zeke = start({
      messages: messagesFor(undefined, undefined, undefined, { thread: openThread }),
    });
    const user = userEvent.setup();
    render(<App />);
    await user.type(await boxOf("#general"), "In the channel");
    await user.type(await threadBox(), "In the thread");
    act(() => zeke.pushMessages(messagesFor()));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: /^Reply/ })).toBeNull());
    expect((await boxOf("#general")).value).toBe("In the channel");
    act(() =>
      zeke.pushMessages(messagesFor(undefined, undefined, undefined, { thread: openThread })),
    );
    await holds(threadBox, "In the thread");
  });

  it("keeps the people picked in it, so they are still mentioned after switching away and back", async () => {
    const zeke = start();
    const user = userEvent.setup();
    render(<App />);
    const box = await boxOf("#general");
    await like.type(box, "Ask @li");
    await screen.findByRole("listbox");
    await like.keys(box, "Enter");
    await waitFor(() => expect(box.value).toBe("Ask @Linus Torvalds "));
    await user.type(box, "first");
    act(() => zeke.pushChannels(channelsFor(design)));
    await holds(() => boxOf("#design"), "");
    act(() => zeke.pushChannels(channelsFor()));
    const back = await boxOf("#general");
    expect(back.value).toBe("Ask @Linus Torvalds first");
    await user.click(back);
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(
        zeke.messageCalls
          .filter(({ name }) => name === "sendMessage")
          .map((call) => call.arguments[3]),
      ).toEqual([`Ask <@${linus.userId}> first`]),
    );
  });

  it("is never mixed up with the edit of a message already sent", async () => {
    start();
    const user = userEvent.setup();
    render(<App />);
    const box = await boxOf("#general");
    await user.type(box, "A new message");
    await user.hover(document.querySelector(`[data-message-id="${plan.id}"]`)!);
    const bar = await screen.findByRole("toolbar", { name: "Message actions" });
    await user.click(within(bar).getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: /Edit message/ }));
    const edit = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Edit message" });
    await user.type(edit, ", edited");
    expect(edit.value).toBe("The plan, edited");
    expect(box.value).toBe("A new message");
    await user.type(box, "!");
    expect(edit.value).toBe("The plan, edited");
    await user.click(
      within(edit.closest("[data-message-edit]")!).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull());
    expect((await boxOf("#general")).value).toBe("A new message!");
  });
});

describe("Restart to update", () => {
  it("restarts at once with nothing typed, and asks first with text that would be lost", async () => {
    const zeke = start({ updates: updateReady });
    const user = userEvent.setup();
    render(<App />);
    const button = await screen.findByRole("button", { name: "Restart to update" });
    await user.click(button);
    await waitFor(() => expect(restarts(zeke)).toBe(1));
    await user.type(await boxOf("#general"), "Not sent");
    await user.click(await screen.findByRole("button", { name: "Restart to update" }));
    const question = await screen.findByRole("alertdialog", { name: "Restart to update?" });
    within(question).getByText("Text you have typed but not sent will be lost.");
    expect(restarts(zeke)).toBe(1);
    await user.click(within(question).getByRole("button", { name: "Restart" }));
    await waitFor(() => expect(restarts(zeke)).toBe(2));
  });
});

// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { StudioScope } from "@zeke/shared";
import { afterEach, expect, it, vi } from "vitest";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type { StudioAnswer } from "../src/studioIpc.ts";
import type {
  StudioMachineLoadZekeApi,
  StudioMachineWarning,
  StudioThreadUse,
} from "../src/studioMachineLoadIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/** The line at the bottom of Studio's sidebar about this computer's memory and disk. */

installDialogShims();

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  studioStore.getState().actions.resetForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scope: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const otherScope: StudioScope = { accountId: adaAccount.id, workspaceId: "w-design" };

// Each test's warnings are later ones than the test's before it, as main counts them.
let appearance = 100;
const warningOf = (overrides: Partial<StudioMachineWarning>): StudioMachineWarning => ({
  memoryLow: false,
  diskFreeBytes: null,
  appearance: ++appearance,
  ...overrides,
});
const memoryLow = () => warningOf({ memoryLow: true });
const diskLow = (bytes: number) => warningOf({ diskFreeBytes: bytes });

type Answer = StudioAnswer<ReadonlyArray<StudioThreadUse>>;
const threadUse = (
  chatId: string,
  title: string,
  bytes: number | null,
  shared = false,
): StudioThreadUse => ({ chatId, title, bytes, shared });

const mount = async (handlers: Partial<StudioMachineLoadZekeApi> = {}) => {
  const zeke = stubZeke({
    studioSnapshot: { ...emptyStudioSnapshot(scope), scopeRevision: 1 },
    studioMachineLoadHandlers: handlers,
  });
  const closeSearch = vi.fn<() => void>();
  const { unmount } = render(<StudioSidebar pages={{ page: "studio", closeSearch }} />);
  act(() => {
    studioStore.getState().actions.setScope(scope);
    studioStore.getState().actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  return { zeke, closeSearch, unmount, user: userEvent.setup() };
};

const lineNamed = (name: string) => screen.findByRole("button", { name });
/** What a screen reader was told last. */
const readOut = () => screen.getByRole("status").textContent;
const callsOf = (zeke: Awaited<ReturnType<typeof mount>>["zeke"], name: string) =>
  zeke.studioCalls.filter((call) => call.name === name);

it("says nothing while nothing is low", async () => {
  await mount();
  expect(screen.queryByRole("button", { name: /low on memory|disk space/i })).toBeNull();
  expect(readOut()).toBe("");
});

it("says what is low, and follows the number without reading it out again", async () => {
  const { zeke } = await mount();
  const first = diskLow(3_020_000_000);
  act(() => zeke.pushStudioMachineWarning(first));
  await lineNamed("Only 3 GB of disk space left");
  expect(readOut()).toBe("Only 3 GB of disk space left");

  act(() => zeke.pushStudioMachineWarning({ ...first, diskFreeBytes: 2_000_000_000 }));
  await lineNamed("Only 2 GB of disk space left");
  expect(readOut()).toBe("Only 3 GB of disk space left");

  act(() => zeke.pushStudioMachineWarning({ ...diskLow(2_000_000_000), memoryLow: true }));
  await lineNamed("Low on memory and disk space");
  expect(readOut()).toBe("Low on memory and disk space");

  act(() => zeke.pushStudioMachineWarning(null));
  expect(screen.queryByRole("button", { name: /low on memory/i })).toBeNull();
});

it("leaves no words behind for a screen reader to find later", async () => {
  const { zeke } = await mount();
  vi.useFakeTimers();
  act(() => zeke.pushStudioMachineWarning(memoryLow()));
  expect(readOut()).toBe("Your Mac is low on memory");
  act(() => {
    vi.advanceTimersByTime(5_000);
  });
  expect(readOut()).toBe("");
  expect(screen.getByRole("button", { name: "Your Mac is low on memory" })).toBeTruthy();
});

it("does not read the same warning out again when Studio opens again", async () => {
  const warning = memoryLow();
  const handlers = { getStudioMachineWarning: () => Promise.resolve(warning) };
  const { unmount } = await mount(handlers);
  await lineNamed("Your Mac is low on memory");
  expect(readOut()).toBe("Your Mac is low on memory");
  unmount();
  await mount(handlers);
  await lineNamed("Your Mac is low on memory");
  expect(readOut()).toBe("");
});

it("measures only once opened, and opens the thread that is clicked", async () => {
  const measured = Promise.withResolvers<Answer>();
  const { zeke, closeSearch, user } = await mount({ getStudioMachineUse: () => measured.promise });
  act(() => zeke.pushStudioMachineWarning(memoryLow()));
  const line = await lineNamed("Your Mac is low on memory");
  expect(callsOf(zeke, "getStudioMachineUse")).toHaveLength(0);

  await user.click(line);
  const list = await screen.findByRole("dialog", { name: "Your Mac is low on memory" });
  expect(callsOf(zeke, "getStudioMachineUse").map((call) => call.args)).toEqual([
    [{ resource: "memory", expectedScope: scope }],
  ]);
  expect(list.textContent).toContain("Measuring…");
  await act(async () =>
    measured.resolve({
      ok: true,
      data: [
        threadUse("c-big", "Fix signup redirect", 2_100_000_000),
        threadUse("c-codex", "Pricing ideas", 900_000_000, true),
        threadUse("c-gone", " ", null),
      ],
    }),
  );
  expect(
    within(list)
      .getAllByRole("button")
      .map((row) => row.getAttribute("aria-label")),
  ).toEqual([
    "Fix signup redirect, 2.1 GB",
    "Pricing ideas, 900 MB shared",
    "New conversation, Not measured",
  ]);

  await user.click(within(list).getByRole("button", { name: /^Pricing ideas/ }));
  expect(studioStore.getState().selectedChatId).toBe("c-codex");
  expect(closeSearch).toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("opens from the keyboard, and Escape gives the focus back", async () => {
  const { zeke, user } = await mount();
  act(() => zeke.pushStudioMachineWarning(memoryLow()));
  const line = await lineNamed("Your Mac is low on memory");
  line.focus();
  await user.keyboard("{Enter}");
  const list = await screen.findByRole("dialog");
  await within(list).findByText("None in this workspace.");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(line);
});

it("says so when it can't measure", async () => {
  const { zeke, user } = await mount({
    getStudioMachineUse: () => Promise.reject(new Error("gone")),
  });
  act(() => zeke.pushStudioMachineWarning(diskLow(3_000_000_000)));
  await user.click(await lineNamed("Only 3 GB of disk space left"));
  expect(await screen.findByText("Couldn't measure this right now.")).toBeTruthy();
});

it("never shows one workspace's threads after switching to another", async () => {
  const answers: Array<(use: Answer) => void> = [];
  const { zeke, user } = await mount({
    getStudioMachineUse: () => new Promise((resolve) => answers.push(resolve)),
  });
  act(() => zeke.pushStudioMachineWarning(memoryLow()));
  await user.click(await lineNamed("Your Mac is low on memory"));
  await screen.findByRole("dialog");
  zeke.setStudioSnapshot({ ...emptyStudioSnapshot(otherScope), scopeRevision: 1 });
  act(() => studioStore.getState().actions.setScope(otherScope));
  await waitFor(() => expect(answers).toHaveLength(2));
  expect(callsOf(zeke, "getStudioMachineUse")[1]?.args).toEqual([
    { resource: "memory", expectedScope: otherScope },
  ]);

  await act(async () =>
    answers[0]?.({ ok: true, data: [threadUse("c-secret", "Secret plan", 5)] }),
  );
  expect(document.body.textContent).not.toContain("Secret plan");
  await act(async () => answers[1]?.({ ok: true, data: [] }));
  await screen.findByText("None in this workspace.");
});

it("can be dismissed, and moves the focus on", async () => {
  const { zeke, user } = await mount();
  const warning = { ...diskLow(1_500_000_000), memoryLow: true };
  act(() => zeke.pushStudioMachineWarning(warning));
  const words = "Low on memory and disk space";
  await lineNamed(words);
  await user.click(screen.getByRole("button", { name: `Dismiss: ${words}` }));
  expect(callsOf(zeke, "dismissStudioMachineWarning")[0]?.args).toEqual([warning.appearance]);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Settled/ }));
});

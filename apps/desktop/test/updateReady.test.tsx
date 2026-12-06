// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { UpdatesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { UpdateReady } from "../src/renderer/components/update-ready.tsx";
import { useUpdates } from "../src/renderer/lib/useUpdates.ts";
import {
  adaAccount,
  adaInEngine,
  emptyView,
  idleUpdates,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ready: UpdatesViewEncoded = { ...idleUpdates, status: "ready", newVersion: "0.2.0" };
const restarting: UpdatesViewEncoded = { ...ready, status: "restarting" };

/** The control alone, over the fake main process, with or without text not sent. */
function Control({ hasDrafts }: { hasDrafts: boolean }) {
  return <UpdateReady updates={useUpdates()} hasDrafts={() => hasDrafts} />;
}

describe("Update ready", () => {
  it("shows in the sidebar only while an update is ready", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: adaInEngine,
    });
    render(<App />);
    expect(await screen.findByRole("complementary", { name: "Workspace" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Update ready" })).toBeNull();

    act(() => zeke.pushUpdates(ready));
    expect(await screen.findByRole("heading", { name: "Update ready" })).toBeTruthy();
    expect(screen.getByText("Zeke 0.2.0 is ready to install.")).toBeTruthy();

    act(() => zeke.pushUpdates({ ...idleUpdates, status: "downloading", newVersion: "0.3.0" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Update ready" })).toBeNull());
  });

  it("restarts at once when no text box holds text not sent", async () => {
    const zeke = stubZeke({ updates: ready, answerUpdates: { installUpdate: restarting } });
    const user = userEvent.setup();
    render(<Control hasDrafts={false} />);

    await user.click(await screen.findByRole("button", { name: "Restart to update" }));
    expect(zeke.updateCalls).toEqual([{ name: "installUpdate" }]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect((await screen.findByRole("status")).textContent).toBe("Restarting…");
    expect(screen.queryByRole("button", { name: "Restart to update" })).toBeNull();
  });

  it("asks first when text typed and not sent would be lost", async () => {
    const zeke = stubZeke({ updates: ready });
    const user = userEvent.setup();
    render(<Control hasDrafts />);

    await user.click(await screen.findByRole("button", { name: "Restart to update" }));
    const question = await screen.findByRole("alertdialog", { name: "Restart to update?" });
    expect(question.textContent).toContain("Text you have typed but not sent will be lost.");
    await user.click(within(question).getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(zeke.updateCalls).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Restart to update" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Restart" }),
    );
    expect(zeke.updateCalls).toEqual([{ name: "installUpdate" }]);
  });

  // A restart that did not happen returns to ready: the card says why.
  it("says in the card why a restart did not happen while the update is still ready", async () => {
    const notice = "Zeke could not confirm the update. Check your connection and try again.";
    stubZeke({ updates: { ...ready, notice } });
    render(<Control hasDrafts={false} />);

    expect((await screen.findByRole("status")).textContent).toBe(notice);
    expect(screen.getByRole("heading", { name: "Update ready" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Restart to update" })).toBeTruthy();
  });

  it("says so in its place when the update could not be installed", async () => {
    const notice = "Zeke could not install the update. It will try again later.";
    stubZeke({ updates: { ...idleUpdates, notice } });
    render(<Control hasDrafts={false} />);

    expect((await screen.findByRole("status")).textContent).toBe(notice);
    expect(screen.queryByRole("button", { name: "Restart to update" })).toBeNull();
  });
});

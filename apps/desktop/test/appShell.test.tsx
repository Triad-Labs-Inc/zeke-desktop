// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { HealthReportEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyView,
  installDialogShims,
  openAccountsSettings,
  report,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AppShell", () => {
  it("shows the onboarding canvas, not an empty rail and sidebar, when no account is signed in", async () => {
    stubZeke();
    render(<App />);

    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "Zeke" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Workspace" })).toBeNull();
    expect(screen.queryByText("No workspace yet")).toBeNull();
    // The strip on top moves the window, clear of the traffic lights.
    expect(document.querySelector(".window-drag")?.className).toContain("h-10");
  });

  it("waits quietly for the workspaces once an account is signed in", async () => {
    stubZeke({ view: { ...emptyView, accounts: [adaAccount] } });
    render(<App />);

    expect((await screen.findByRole("status")).textContent).toBe("Loading your workspaces…");
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Zeke" })).toBeNull();
    // Nothing in the corner while loading, so a usual launch flashes nothing.
    expect(screen.queryByRole("button", { name: "Account menu" })).toBeNull();
  });

  it("keeps Settings in reach from the canvas's corner", async () => {
    stubZeke();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("button", { name: "Continue with Google" });
    const page = await openAccountsSettings(user);
    expect(page.textContent).toContain("No accounts yet.");
  });

  it("opens App status with the report, and Escape closes it back to the trigger", async () => {
    stubZeke();
    const user = userEvent.setup();
    render(<App />);

    const trigger = await screen.findByRole("button", { name: "App status" });
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "App status" });
    expect(dialog.textContent).toContain("ok");
    expect(dialog.textContent).toContain("none");
    expect(dialog.textContent).toContain("2026-11-26T12:00:00.000Z");
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps Check again pending until the main process answers", async () => {
    const answers: Array<(report: HealthReportEncoded) => void> = [];
    stubZeke({ getHealthReport: () => new Promise((resolve) => answers.push(resolve)) });
    const user = userEvent.setup();
    render(<App />);
    answers[0]?.(report);

    await user.click(await screen.findByRole("button", { name: "App status" }));
    const checkAgain = await screen.findByRole("button", { name: "Check again" });
    await user.click(checkAgain);

    expect(answers).toHaveLength(2);
    expect(checkAgain.hasAttribute("data-pending")).toBe(true);
    answers[1]?.({ ...report, checkedAt: "2026-11-26T12:05:00.000Z" });
    await waitFor(() => expect(checkAgain.hasAttribute("data-pending")).toBe(false));
    expect(screen.getByRole("dialog").textContent).toContain("2026-11-26T12:05:00.000Z");
  });

  it("marks the status as a problem when the main process does not answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    stubZeke({ getHealthReport: () => Promise.reject(new Error("no answer")) });
    const user = userEvent.setup();
    render(<App />);

    const trigger = await screen.findByRole("button", { name: "App status: problem" });
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "App status" });
    expect(dialog.textContent).toContain("The main process did not answer.");
  });
});

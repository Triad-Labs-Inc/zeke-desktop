// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { HealthReportEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { adaAccount, emptyView, installDialogShims, report, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AppShell", () => {
  it("offers sign-in when no account is signed in", async () => {
    stubZeke();
    render(<App />);

    expect(screen.getByRole("heading", { level: 1, name: "Zeke" })).toBeTruthy();
    expect(screen.getByText("No workspace yet")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Sign in with Google" })).toBeTruthy();
  });

  it("shows an honest empty state once an account is signed in", async () => {
    stubZeke({ view: { ...emptyView, accounts: [adaAccount] } });
    render(<App />);

    // "Nothing here yet" also shows before the accounts arrive, so first
    // wait for the account itself.
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Accounts" }));
    const dialog = await screen.findByRole("dialog", { name: "Accounts" });
    expect(await within(dialog).findByText("ada@test.invalid")).toBeTruthy();
    await user.keyboard("{Escape}");

    expect(screen.getByText("Nothing here yet")).toBeTruthy();
    expect(screen.getByText("Workspaces come next.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign in with Google" })).toBeNull();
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

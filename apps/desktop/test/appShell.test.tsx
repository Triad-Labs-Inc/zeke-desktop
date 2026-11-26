// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { HealthReportEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ZekeApi } from "../src/ipc.ts";
import { App } from "../src/renderer/App.tsx";

// jsdom has no Web Animations API; ui-sdk asks for running animations before it
// unmounts a closed dialog. None run here.
Object.defineProperty(Element.prototype, "getAnimations", { value: () => [], configurable: true });

// jsdom has no showPopover(), so ui-sdk renders the dialog into <body> instead
// of the top layer, but it still sets the popover attribute, which jsdom's own
// stylesheet hides. Show popovers so the dialog is in the accessibility tree.
document.head.append(
  Object.assign(document.createElement("style"), { textContent: "[popover] { display: block; }" }),
);

const report: HealthReportEncoded = {
  _tag: "HealthReport",
  service: "desktop",
  status: "ok",
  database: "none",
  checkedAt: "2026-11-26T12:00:00.000Z",
};

function stubZeke(getHealthReport: ZekeApi["getHealthReport"]) {
  const zeke: ZekeApi = { getHealthReport };
  vi.stubGlobal("zeke", zeke);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AppShell", () => {
  it("shows honest empty states", () => {
    stubZeke(() => Promise.resolve(report));
    render(<App />);

    expect(screen.getByRole("heading", { level: 1, name: "Zeke" })).toBeTruthy();
    expect(screen.getByText("No workspace yet")).toBeTruthy();
    expect(screen.getByText("Nothing here yet")).toBeTruthy();
    expect(screen.getByText("Sign-in and workspaces come next.")).toBeTruthy();
  });

  it("opens App status with the report, and Escape closes it back to the trigger", async () => {
    stubZeke(() => Promise.resolve(report));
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
    stubZeke(() => new Promise((resolve) => answers.push(resolve)));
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
    stubZeke(() => Promise.reject(new Error("no answer")));
    const user = userEvent.setup();
    render(<App />);

    const trigger = await screen.findByRole("button", { name: "App status: problem" });
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "App status" });
    expect(dialog.textContent).toContain("The main process did not answer.");
  });
});

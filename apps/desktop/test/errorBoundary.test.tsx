// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppErrorBoundary } from "../src/renderer/components/app-error-boundary.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Throws while `state.broken` is set, as a page that fails to render. */
const state = { broken: true };
function Page() {
  if (state.broken) {
    throw new Error("Could not draw #secret-plans for ada@example.com");
  }
  return <p>The workspace</p>;
}

describe("The window's error boundary", () => {
  it("shows a calm card instead of a blank window, and reports the error", () => {
    // React logs the caught error; keep the test's output quiet.
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.broken = true;
    const onError = vi.fn<(error: unknown) => void>();
    render(
      <AppErrorBoundary onError={onError} showDetails={false}>
        <Page />
      </AppErrorBoundary>,
    );
    expect(screen.getByRole("heading", { name: "Something went wrong" })).toBeTruthy();
    expect(screen.getByText(/Your messages and documents are safe/)).toBeTruthy();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });

  it("never shows the error's own text in the installed app", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.broken = true;
    render(
      <AppErrorBoundary onError={() => {}} showDetails={false}>
        <Page />
      </AppErrorBoundary>,
    );
    expect(document.body.textContent).not.toContain("secret-plans");
    expect(document.body.textContent).not.toContain("ada@example.com");
  });

  it("shows the error in development", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.broken = true;
    render(
      <AppErrorBoundary onError={() => {}} showDetails>
        <Page />
      </AppErrorBoundary>,
    );
    expect(document.body.textContent).toContain("Could not draw #secret-plans");
  });

  it("draws the app again with Try again, and reloads the window on request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.broken = true;
    const reload = vi.fn<() => void>();
    const user = userEvent.setup();
    render(
      <AppErrorBoundary onError={() => {}} showDetails={false} reload={reload}>
        <Page />
      </AppErrorBoundary>,
    );
    await user.click(screen.getByRole("button", { name: "Reload window" }));
    expect(reload).toHaveBeenCalledTimes(1);

    state.broken = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByText("The workspace")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Something went wrong" })).toBeNull();
  });
});

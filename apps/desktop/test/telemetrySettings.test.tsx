// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { adaAccount, emptyView, installDialogShims, stubZeke, telemetryOn } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const signedIn = { ...emptyView, accounts: [adaAccount] };

const openGeneral = async (zeke: ReturnType<typeof stubZeke>) => {
  act(() => zeke.pushOpenSettings("general"));
  return screen.findByRole("main", { name: "General" });
};

const switchName = "Send anonymous usage and crash diagnostics";

describe("Settings' diagnostics switch", () => {
  it("is not there in a build without telemetry", async () => {
    const zeke = stubZeke({ view: signedIn });
    render(<App />);
    const page = await openGeneral(zeke);
    await waitFor(() => expect(zeke.telemetryCalls).toContainEqual({ name: "getTelemetry" }));
    await within(page).findByRole("region", { name: "Desktop" });
    expect(within(page).queryByRole("region", { name: "Privacy" })).toBeNull();
    expect(within(page).queryByRole("switch", { name: switchName })).toBeNull();
  });

  it("says what is sent and never, and turns diagnostics off and on", async () => {
    const zeke = stubZeke({ view: signedIn, telemetry: telemetryOn });
    const user = userEvent.setup();
    render(<App />);
    const page = await openGeneral(zeke);
    const group = await within(page).findByRole("region", { name: "Privacy" });
    const toggle = await within(group).findByRole("switch", { name: switchName });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(
      document.getElementById(toggle.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toBe("Helps improve Zeke. Never includes messages, documents, code, or your email.");

    await user.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    await user.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(zeke.telemetryCalls.filter((call) => call.name !== "getTelemetry")).toEqual([
      { name: "setTelemetryEnabled", on: false },
      { name: "setTelemetryEnabled", on: true },
    ]);
  });

  it("follows a change pushed by the main process", async () => {
    const zeke = stubZeke({ view: signedIn, telemetry: telemetryOn });
    render(<App />);
    const page = await openGeneral(zeke);
    const toggle = await within(page).findByRole("switch", { name: switchName });
    act(() => zeke.pushTelemetry({ ...telemetryOn, enabled: false }));
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  });

  it("shows a save-failure notice and lets the person retry the same choice", async () => {
    const notice =
      "Diagnostics are off for this run, but Zeke could not save that choice. Try again.";
    const zeke = stubZeke({
      view: signedIn,
      telemetry: { ...telemetryOn, enabled: false, notice },
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openGeneral(zeke);
    expect((await within(page).findByRole("alert")).textContent).toBe(notice);
    await user.click(within(page).getByRole("button", { name: "Try again" }));
    expect(zeke.telemetryCalls.filter((call) => call.name !== "getTelemetry")).toEqual([
      { name: "setTelemetryEnabled", on: false },
    ]);
  });
});

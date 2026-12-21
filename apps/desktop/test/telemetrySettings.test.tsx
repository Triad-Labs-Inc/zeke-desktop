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

const switchName = "Send usage and crash diagnostics";
const replayName = "Record masked session replays";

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
    ).toContain("Pseudonymous: linked to a random account ID, never your name or email.");
    expect(group.textContent).toContain(
      "Turning this off also stops our server from recording account activity",
    );
    expect(group.textContent?.toLowerCase()).not.toContain("anonymous");

    await user.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    await user.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(zeke.telemetryCalls.filter((call) => call.name !== "getTelemetry")).toEqual([
      { name: "setTelemetryEnabled", on: false },
      { name: "setTelemetryEnabled", on: true },
    ]);
  });

  it("offers masked session replay apart, off at first, and only with diagnostics on", async () => {
    const zeke = stubZeke({ view: signedIn, telemetry: telemetryOn });
    const user = userEvent.setup();
    render(<App />);
    const page = await openGeneral(zeke);
    const replay = await within(page).findByRole("switch", { name: replayName });
    const diagnostics = within(page).getByRole("switch", { name: switchName });
    const description = () =>
      document.getElementById(replay.getAttribute("aria-describedby") ?? "")?.textContent;
    expect(replay.getAttribute("aria-checked")).toBe("false");
    expect(description()).toContain("with all text and inputs masked");
    expect(description()).not.toContain("Needs diagnostics on.");

    await user.click(replay);
    await waitFor(() => expect(replay.getAttribute("aria-checked")).toBe("true"));
    await user.click(diagnostics);
    await waitFor(() => expect(replay.getAttribute("aria-checked")).toBe("false"));
    expect(description()).toContain("Needs diagnostics on.");
    await user.click(replay);
    expect(zeke.telemetryCalls.filter((call) => call.name !== "getTelemetry")).toEqual([
      { name: "setSessionReplayEnabled", on: true },
      { name: "setTelemetryEnabled", on: false },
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

  it("shows a save-failure notice and saves again without making a choice", async () => {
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
      { name: "retryTelemetrySave" },
    ]);
    await waitFor(() => expect(within(page).queryByRole("alert")).toBeNull());
  });
});

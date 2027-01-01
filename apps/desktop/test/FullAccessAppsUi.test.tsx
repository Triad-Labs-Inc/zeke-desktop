// @vitest-environment jsdom
import type { StudioSettings, WorkspacesViewEncoded } from "@zeke/shared";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ConnectionEncoded } from "../src/connectionsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { readKeepsAsking, writeKeepsAsking } from "../src/renderer/lib/studioApps.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type { StudioAnswer, StudioLetFullAccessUseAppsRequest } from "../src/studioIpc.ts";
import { fakeConnection, overviewOf } from "./fakeConnections.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, emptyView, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { appsScope, connected, fernhill } from "./studioAppsScenes.tsx";

installDialogShims();

// The settings load on first use, which can take longer than a test waits.
beforeAll(() => import("../src/renderer/components/connections/connections-settings.tsx"));

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const marlow = { id: "w-marlow", name: "Marlow Studio", role: "member" } as const;
const workspaces: WorkspacesViewEncoded = {
  _tag: "WorkspacesView",
  accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [fernhill, marlow] }],
  selected: appsScope,
  notice: null,
};
const name = "Full access can use apps without asking";
const title = "Let Full access cover your apps too?";
const yes = "Yes, go ahead without asking";
const failed = { ok: false, error: "internal_error", message: "The disk is full." } as const;
const settingsWith = (fullAccessMayUseApps: boolean): StudioSettings => ({
  titleModel: "auto",
  fullAccessMayUseApps,
});

/** One that Zeke has no list of tools for. */
const unlisted = (appName: string, more: Partial<ConnectionEncoded> = {}) =>
  fakeConnection({ connectionId: appName, appId: null, name: appName, ...more });

/** Settings › Connections, at the connected apps. */
const openConnected = async ({
  isOn = false,
  apps = connected,
  isStudioOn = true,
  save = ({ mayUseApps }) => ({ ok: true, data: settingsWith(mayUseApps) }),
}: {
  isOn?: boolean;
  apps?: ReadonlyArray<ConnectionEncoded>;
  isStudioOn?: boolean;
  save?: (
    request: StudioLetFullAccessUseAppsRequest,
  ) => StudioAnswer<StudioSettings> | Promise<StudioAnswer<StudioSettings>>;
} = {}) => {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    connections: { getConnections: () => overviewOf(apps) },
    studioSnapshot: {
      ...emptyStudioSnapshot(appsScope),
      enabled: isStudioOn,
      settings: settingsWith(isOn),
    },
    studioHandlers: { letStudioFullAccessUseApps: async (request) => save(request) },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole("heading", { level: 2, name: fernhill.name });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  act(() => zeke.pushOpenSettings("general"));
  const sections = await screen.findByRole("navigation", { name: "Settings sections" });
  await user.click(await within(sections).findByRole("button", { name: "Connections" }));
  await user.click(await screen.findByRole("tab", { name: /^Connected/ }));
  const callsTo = (call: string) =>
    zeke.studioCalls.filter((each) => each.name === call).map(({ args }) => args[0]);
  return { user, callsTo, zeke };
};
const theSwitch = () => screen.findByRole("switch", { name });

describe("Full access over the connected apps, in Settings", () => {
  it("says what it covers before it goes on, and saves nothing without that yes", async () => {
    writeKeepsAsking(appsScope, true);
    const { user, callsTo } = await openConnected();
    const control = await theSwitch();
    expect(control.getAttribute("aria-checked")).toBe("false");
    const detail = document.getElementById(control.getAttribute("aria-describedby") ?? "");
    expect(detail?.textContent).toContain("When off, agents ask wherever you chose Ask.");

    await user.click(control);
    const first = await screen.findByRole("alertdialog", { name: title });
    await user.click(within(first).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(control));
    expect(callsTo("letStudioFullAccessUseApps")).toEqual([]);
    expect(readKeepsAsking(appsScope)).toBe(true);

    await user.click(control);
    const dialog = await screen.findByRole("alertdialog", { name: title });
    const described = document.getElementById(dialog.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toBe(
      "Agents could then create and change things in Linear, Notion and Stripe without asking. " +
        "What you blocked stays blocked. " +
        "Applies to every thread with Full access, also to what waits now. " +
        "You can still make one app ask, in Connections.",
    );
    await user.click(within(dialog).getByRole("button", { name: yes }));
    await waitFor(() => expect(control.getAttribute("aria-checked")).toBe("true"));
    expect(callsTo("letStudioFullAccessUseApps")).toEqual([
      { mayUseApps: true, expectedScope: appsScope },
    ]);
    expect(readKeepsAsking(appsScope)).toBe(false);
  });

  it("names only the apps it would change something in", async () => {
    const { user } = await openConnected({
      apps: [
        fakeConnection({ connectionId: "elsewhere", name: "Elsewhere", workspaceIds: ["w-other"] }),
        fakeConnection({ connectionId: "asks", name: "Asks", stillAsksInFullAccess: true }),
        fakeConnection({
          connectionId: "deletes",
          name: "Deletes",
          rules: { groups: { read: "allow", write: "allow", delete: "ask" }, tools: {} },
        }),
      ],
    });
    await user.click(await theSwitch());
    const dialog = await screen.findByRole("alertdialog", { name: title });
    expect(dialog.textContent).toContain("create, change and delete things in Deletes without");
  });

  it("says that an app Zeke doesn't know may delete too, by a link or on this computer", async () => {
    const { user } = await openConnected({
      apps: [
        fakeConnection(),
        unlisted("Rota"),
        unlisted("Shelf", {
          server: {
            _tag: "local",
            command: "shelf",
            args: [],
            folder: "/home",
            environmentNames: [],
          },
        }),
        unlisted("Quiet", {
          rules: { groups: { read: "block", write: "block", delete: "block" }, tools: {} },
        }),
      ],
    });
    await user.click(await theSwitch());
    const dialog = await screen.findByRole("alertdialog", { name: title });
    expect(dialog.textContent).toContain(
      "create and change things in Linear, Rota and Shelf without asking. " +
        "Zeke can’t tell which tools of Rota and Shelf delete things, so agents may delete there too. " +
        "What you blocked stays blocked.",
    );
  });

  it("marks what hides in an app's name, and keeps each name apart", async () => {
    const { user } = await openConnected({
      apps: [fakeConnection(), unlisted("Tok\u202Eens\u200B"), unlisted("מסמכים")],
    });
    await user.click(await theSwitch());
    const dialog = await screen.findByRole("alertdialog", { name: title });
    expect(dialog.textContent).toContain(
      "things in Linear, Tok[U+202E]ens[U+200B] and מסמכים without asking. " +
        "Zeke can’t tell which tools of Tok[U+202E]ens[U+200B] and מסמכים delete things",
    );
    expect(dialog.textContent).not.toMatch(/[\u202E\u200B]/);
    expect(Array.from(dialog.querySelectorAll("bdi"), (each) => each.textContent)).toEqual([
      "Linear",
      "Tok[U+202E]ens[U+200B]",
      "מסמכים",
      "Tok[U+202E]ens[U+200B]",
      "מסמכים",
    ]);
  });

  it("counts the rest from the fourth name on", async () => {
    const { user } = await openConnected({
      apps: ["A", "B", "C", "D"].map((one) => unlisted(one)),
    });
    await user.click(await theSwitch());
    const dialog = await screen.findByRole("alertdialog", { name: title });
    expect(dialog.textContent).toContain("things in A, B and 2 more without asking.");
  });

  it("goes off at once, and keeps the question in threads away", async () => {
    const { user, callsTo } = await openConnected({ isOn: true });
    const control = await theSwitch();
    expect(control.getAttribute("aria-checked")).toBe("true");
    await user.click(control);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(control.getAttribute("aria-checked")).toBe("false"));
    expect(callsTo("letStudioFullAccessUseApps")).toEqual([
      { mayUseApps: false, expectedScope: appsScope },
    ]);
    expect(readKeepsAsking(appsScope)).toBe(true);
  });

  it("says that it can't be pressed while it goes off", async () => {
    const saving = Promise.withResolvers<StudioAnswer<StudioSettings>>();
    const { user, callsTo } = await openConnected({ isOn: true, save: () => saving.promise });
    const control = await theSwitch();
    await user.click(control);
    expect(control.getAttribute("aria-checked")).toBe("false");
    expect(control.getAttribute("aria-disabled")).toBe("true");
    await user.click(control);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await act(async () => saving.resolve({ ok: true, data: settingsWith(false) }));
    expect(control.getAttribute("aria-disabled")).toBeNull();
    expect(callsTo("letStudioFullAccessUseApps")).toHaveLength(1);
  });

  it("goes back on when that can't be saved, and says so here alone", async () => {
    const { user } = await openConnected({ isOn: true, save: () => failed });
    const control = await theSwitch();
    await user.click(control);
    expect((await screen.findByRole("alert")).textContent).toBe(failed.message);
    expect(control.getAttribute("aria-checked")).toBe("true");
    expect(studioStore.getState().actionError).toBeNull();
    expect(readKeepsAsking(appsScope)).toBe(false);
  });

  it("says that it could not go off also when the page was left by then", async () => {
    const saving = Promise.withResolvers<StudioAnswer<StudioSettings>>();
    const { user } = await openConnected({ isOn: true, save: () => saving.promise });
    await user.click(await theSwitch());
    const sections = screen.getByRole("navigation", { name: "Settings sections" });
    await user.click(within(sections).getByRole("button", { name: "General" }));
    await act(async () => saving.resolve(failed));
    expect((await screen.findByRole("alert")).textContent).toBe(
      `Your change to Full access wasn’t kept. ${failed.message}`,
    );
  });

  it.each([
    ["refused", (saving: PromiseWithResolvers<typeof failed>) => saving.resolve(failed)],
    ["lost", (saving: PromiseWithResolvers<typeof failed>) => saving.reject(new Error("gone"))],
  ] as const)(
    "says that it could not go off when that is %s in another workspace",
    async (_, end) => {
      const saving = Promise.withResolvers<typeof failed>();
      const { user, zeke } = await openConnected({ isOn: true, save: () => saving.promise });
      await user.click(await theSwitch());
      act(() =>
        zeke.pushWorkspaces({ ...workspaces, selected: { ...appsScope, workspaceId: marlow.id } }),
      );
      await waitFor(() => expect(studioStore.getState().scope?.workspaceId).toBe(marlow.id));
      await act(async () => end(saving));
      expect((await screen.findByRole("alert")).textContent).toMatch(
        /^Your change to Full access wasn’t kept\. /,
      );
      expect(studioStore.getState().actionError).toBeNull();
    },
  );

  it("stays off when the yes can't be saved, with the reason in the dialog", async () => {
    const { user } = await openConnected({ save: () => failed });
    const control = await theSwitch();
    await user.click(control);
    const dialog = await screen.findByRole("alertdialog", { name: title });
    await user.click(within(dialog).getByRole("button", { name: yes }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(failed.message);
    expect(control.getAttribute("aria-checked")).toBe("false");
  });

  it("follows what main says while the page is open", async () => {
    await openConnected();
    const control = await theSwitch();
    act(() => {
      const { scopeRevision, actions } = studioStore.getState();
      actions.applyChangedEvent({
        ...appsScope,
        stream: "scope",
        baseRevision: scopeRevision,
        nextRevision: scopeRevision + 1,
        patches: [{ kind: "settings_changed", settings: settingsWith(true) }],
      });
    });
    await waitFor(() => expect(control.getAttribute("aria-checked")).toBe("true"));
  });

  it("is left out while Studio has another workspace open", async () => {
    await openConnected({ isOn: true });
    await theSwitch();
    act(() => studioStore.setState({ scope: { ...appsScope, workspaceId: "w-other" } }));
    expect(screen.queryByRole("switch", { name })).toBeNull();
  });

  it.each([
    ["no app is connected", { apps: [] }, "Find an app"],
    ["Studio is off", { isStudioOn: false }, /^Linear/],
  ] as const)("is left out while %s", async (_, scene, shown) => {
    await openConnected(scene);
    expect(await screen.findByRole("button", { name: shown })).toBeTruthy();
    expect(screen.queryByRole("switch", { name })).toBeNull();
  });
});

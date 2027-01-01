// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ConnectionEncoded, ConnectionsAnswer } from "../src/connectionsIpc.ts";
import type {
  LocalServerDetails,
  LocalServerReviewed,
  LocalServerSheet,
  LocalServerTrusted,
} from "../src/localServersIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { useLocalServerDetails } from "../src/renderer/lib/useLocalServerDetails.ts";
import {
  answered,
  type ConnectionsAnswers,
  fakeConnection,
  fakeTool,
  overviewOf,
} from "./fakeConnections.ts";
import { adaAccount, emptyView, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

// The app loads this page when it is opened, which can take longer than a test waits for it.
beforeAll(() => import("../src/renderer/components/connections/connections-settings.tsx"));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const fernhill = { id: "w-fernhill", name: "Fernhill Labs", role: "owner" } as const;
const scope = { accountId: adaAccount.id, workspaceId: fernhill.id };
const workspaces: WorkspacesViewEncoded = {
  _tag: "WorkspacesView",
  accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [fernhill] }],
  selected: scope,
  notice: null,
};
const projects = [
  { projectId: "p-checkout", name: "Checkout" },
  { projectId: "p-website", name: "Website" },
];
const secret = "typed-value-that-stays-out-of-sight";

const sheet: LocalServerSheet = {
  program: "/usr/bin/node",
  interpreters: [],
  scripts: ["~/projects/checkout/tools/design-tokens.mjs"],
  packages: [],
  options: "--read-only",
  folder: "~/projects/checkout",
};
const review = (reviewId: string): LocalServerReviewed => ({
  kind: "ready",
  reviewId,
  name: "Design tokens",
  sheet,
  values: [{ name: "DESIGN_API_KEY", source: "missing", mayKeep: true }],
  projects: ["Checkout"],
});

const localConnection = (more: Partial<ConnectionEncoded> = {}) =>
  fakeConnection({
    connectionId: "connection-tokens",
    appId: null,
    name: "Design tokens",
    server: {
      _tag: "local",
      command: "node",
      args: ["./tools/design-tokens.mjs"],
      folder: "/projects/checkout",
      environmentNames: ["DESIGN_API_KEY"],
    },
    accountLabel: null,
    projectIds: ["p-checkout"],
    tools: [fakeTool("read_tokens", "read")],
    ...more,
  });
const working: LocalServerDetails = {
  draft: {
    name: "Design tokens",
    commandLine: "node ./tools/design-tokens.mjs",
    folder: "~/projects/checkout",
    environmentNames: ["DESIGN_API_KEY"],
  },
  values: [{ name: "DESIGN_API_KEY", source: "kept", mayKeep: true }],
  isStarting: false,
  hasListed: true,
  trouble: null,
  untrusted: null,
  hasScript: true,
};

/** Main with these connections, and `details` for each tool on this computer. */
const mainWith = (first: ReadonlyArray<ConnectionEncoded>, details = working) => {
  const main = { connections: [...first], details };
  const one = (id: string) => main.connections.find(({ connectionId }) => connectionId === id);
  const answers = {
    getConnections: () => overviewOf(main.connections),
    getConnectionProjects: () => answered(projects),
    readConnection: (_account, _workspace, id) => {
      const found = one(id);
      return found === undefined ? { status: "ended" } : answered(found);
    },
    readLocalServer: () => answered(main.details),
    findLocalValues: (_account, _workspace, _id, names) =>
      answered(
        names.map((name) =>
          name === "OPENAI_API_KEY" || name === "GITHUB_PERSONAL_ACCESS_TOKEN"
            ? { name, source: "missing" as const, mayKeep: false }
            : {
                name,
                source: name === "TOKEN_PATH" ? ("found" as const) : ("missing" as const),
                mayKeep: true,
              },
        ),
      ),
    setConnectionProjects: (_account, _workspace, id, projectIds) => {
      const found = one(id);
      if (found === undefined) return { status: "ended" };
      const after = { ...found, projectIds };
      main.connections = main.connections.map((other) => (other === found ? after : other));
      return answered(after);
    },
  } satisfies ConnectionsAnswers;
  return { main, answers };
};

const openConnections = async (connections: ConnectionsAnswers) => {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    connections,
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole("heading", { level: 2, name: fernhill.name });
  act(() => zeke.pushOpenSettings("general"));
  const sections = await screen.findByRole("navigation", { name: "Settings sections" });
  await user.click(await within(sections).findByRole("button", { name: "Connections" }));
  await screen.findByRole("tab", { name: /^Discover/ });
  const callsTo = (name: string) => zeke.connectionCalls.filter((call) => call.name === name);
  return { zeke, user, callsTo };
};

const openForm = async (answers: ConnectionsAnswers) => {
  const opened = await openConnections(answers);
  await opened.user.click(screen.getByRole("button", { name: "Add unlisted app" }));
  await opened.user.click(await screen.findByRole("tab", { name: "On this computer" }));
  await screen.findByRole("radio", { name: "Only in Checkout" });
  return opened;
};

const openTool = async (answers: ConnectionsAnswers, name = "Design tokens") => {
  const opened = await openConnections(answers);
  await opened.user.click(screen.getByRole("tab", { name: /^Connected/ }));
  await opened.user.click(await screen.findByRole("button", { name: new RegExp(`^${name}`) }));
  await screen.findByRole("heading", { level: 1, name });
  return opened;
};

type User = Awaited<ReturnType<typeof openForm>>["user"];
const fill = async (user: User, command: string) => {
  await user.type(screen.getByRole("textbox", { name: "Name" }), "Design tokens");
  await user.type(screen.getByRole("textbox", { name: "Command" }), command);
  await user.type(
    screen.getByRole("textbox", { name: "Folder it runs in" }),
    "~/projects/checkout",
  );
};
const addName = async (user: User, name: string) => {
  await user.click(screen.getByRole("button", { name: "Add a name" }));
  await user.type(screen.getByRole("textbox", { name: "Name of the value" }), `${name}{Enter}`);
};
const check = (user: User) => user.click(screen.getByRole("button", { name: "Check the command" }));

/** Looks at the command of a tool for `place`, and comes back to other news of the projects. */
const backFromReview = async (place: string, later: ConnectionsAnswer<typeof projects>) => {
  let isLater = false;
  const opened = await openForm({
    ...mainWith([]).answers,
    getConnectionProjects: () => (isLater ? later : answered(projects.slice(0, 1))),
    reviewLocalServer: () => answered(review("review-1")),
  });
  const { user } = opened;
  await fill(user, "node ./server.mjs");
  await user.click(screen.getByRole("radio", { name: "In every project" }));
  await user.click(screen.getByRole("radio", { name: place }));
  await check(user);
  isLater = true;
  await user.click(await screen.findByRole("button", { name: "Change the command" }));
  return opened;
};

describe("Adding a tool on this computer", () => {
  it("shows what will run, and starts it only after the person's yes", async () => {
    const { main, answers } = mainWith([]);
    const { user, callsTo } = await openForm({
      ...answers,
      reviewLocalServer: () => answered(review("review-1")),
      trustLocalServer: () => {
        const connection = localConnection();
        main.connections = [connection];
        return answered({ kind: "trusted", connection });
      },
    });
    await fill(user, "node ./tools/design-tokens.mjs --read-only");
    await addName(user, "TOKEN_PATH");
    await addName(user, "DESIGN_API_KEY");
    expect(await screen.findByText("Found on this computer")).toBeTruthy();
    await user.click(await screen.findByRole("button", { name: "Add a value for DESIGN_API_KEY" }));
    const field = screen.getByLabelText("Value of DESIGN_API_KEY");
    expect(field.getAttribute("type")).toBe("password");
    await user.type(field, secret);
    await check(user);

    const title = await screen.findByRole("heading", {
      level: 1,
      name: "Let Design tokens run on this computer?",
    });
    await waitFor(() => expect(document.activeElement).toBe(title));
    expect(screen.getByText("/usr/bin/node")).toBeTruthy();
    expect(screen.getByText("Checkout only")).toBeTruthy();
    // Typed, so it is set; and only its name shows, here and in what main was asked to look at.
    expect(screen.queryByText(/not set yet/)).toBeNull();
    expect(document.body.innerHTML).not.toContain(secret);
    expect(callsTo("reviewLocalServer")[0]?.args[2]).toEqual({
      kind: "new",
      name: "Design tokens",
      commandLine: "node ./tools/design-tokens.mjs --read-only",
      folder: "~/projects/checkout",
      environmentNames: ["TOKEN_PATH", "DESIGN_API_KEY"],
      projectIds: ["p-checkout"],
    });
    expect(callsTo("trustLocalServer")).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Trust and start" }));
    expect(callsTo("trustLocalServer")[0]?.args.slice(2)).toEqual([
      "review-1",
      { DESIGN_API_KEY: secret },
    ]);
    expect(await screen.findByRole("heading", { level: 1, name: "Design tokens" })).toBeTruthy();
  });

  it("stays on the tabs when the list could not be read after the yes", async () => {
    let canRead = true;
    const { answers } = mainWith([]);
    const { user } = await openForm({
      ...answers,
      getConnections: () => (canRead ? overviewOf([]) : { status: "error", message: "Not read." }),
      reviewLocalServer: () => answered(review("review-1")),
      trustLocalServer: () => {
        canRead = false;
        return answered({ kind: "trusted", connection: localConnection() });
      },
    });
    await fill(user, "node ./tools/design-tokens.mjs --read-only");
    await check(user);
    await user.click(await screen.findByRole("button", { name: "Trust and start" }));
    expect(await screen.findByText("Design tokens was added.")).toBeTruthy();
    expect(screen.getByText("Not read.")).toBeTruthy();
  });

  it("explains a refusal in the window, without sending the command anywhere", async () => {
    const { user, callsTo } = await openForm(mainWith([]).answers);
    await fill(user, `DESIGN_API_KEY=${secret} node ./server.mjs`);
    expect(
      await screen.findByText("The value of DESIGN_API_KEY is written in the command"),
    ).toBeTruthy();
    const command = screen.getByRole("textbox", { name: "Command" });
    await user.clear(command);
    await user.type(command, "npx research\u200b-tools@latest");
    await check(user);
    expect(screen.getByText("research[U+200B]-tools@latest has no fixed version")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(command));
    expect(callsTo("reviewLocalServer")).toHaveLength(0);
  });

  it("keeps the focus in the values when one is removed", async () => {
    const { user } = await openForm(mainWith([]).answers);
    await addName(user, "TOKEN_PATH");
    await addName(user, "DESIGN_API_KEY");
    await user.click(screen.getByRole("button", { name: "Add a name" }));
    await user.click(screen.getByRole("button", { name: "Remove TOKEN_PATH" }));
    const field = screen.getByRole("textbox", { name: "Name of the value" });
    await waitFor(() => expect(document.activeElement).toBe(field));
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Remove DESIGN_API_KEY" }));
    const add = screen.getByRole("button", { name: "Add a name" });
    await waitFor(() => expect(document.activeElement).toBe(add));
  });

  it("doesn't take a value for an agent's sign-in, nor a name that changes programs", async () => {
    const { user } = await openForm(mainWith([]).answers);
    await addName(user, "OPENAI_API_KEY");
    expect(await screen.findByText(/^Not set\. Zeke doesn’t keep OPENAI_API_KEY/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Add a value/ })).toBeNull();
    await addName(user, "NODE_OPTIONS");
    expect(screen.getByRole("alert").textContent).toMatch(/^NODE_OPTIONS can’t be passed on/);
    const name = screen.getByRole("textbox", { name: "Name of the value" });
    await user.clear(name);
    await user.type(name, "GITHUB_TOKEN{Enter}");
    expect(screen.getByRole("alert").textContent).toContain("which Zeke never passes on");
  });

  it("says where a sign-in that Zeke doesn't keep has to be set, and lets the person go on", async () => {
    const name = "GITHUB_PERSONAL_ACCESS_TOKEN";
    const words = `Zeke doesn’t keep ${name}. Set it in the environment Zeke starts with, then open Zeke again.`;
    const ready = review("review-1");
    const { user } = await openForm({
      ...mainWith([]).answers,
      reviewLocalServer: () =>
        answered({ ...ready, values: [{ name, source: "missing", mayKeep: false }] }),
    });
    await fill(user, "node ./server.mjs");
    await addName(user, name);
    expect(await screen.findByText(`Not set. ${words}`)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Add a value/ })).toBeNull();
    await check(user);
    expect(await screen.findByText(words)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Trust and start" })).toHaveProperty(
      "disabled",
      false,
    );
  });

  it("looks once more after a yes that wasn't saved, so that the next one counts", async () => {
    let looks = 0;
    const { main, answers } = mainWith([]);
    const { user, callsTo } = await openForm({
      ...answers,
      reviewLocalServer: () => {
        looks += 1;
        return answered(review(`review-${looks}`));
      },
      trustLocalServer: (_account, _workspace, reviewId) => {
        if (reviewId === "review-1") return { status: "error", message: "Not saved." };
        main.connections = [localConnection()];
        return answered({ kind: "trusted", connection: localConnection() });
      },
    });
    await fill(user, "node ./server.mjs");
    await check(user);
    await user.click(await screen.findByRole("button", { name: "Trust and start" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Not saved.");
    await user.click(screen.getByRole("button", { name: "Trust and start" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Design tokens" })).toBeTruthy();
    expect(callsTo("trustLocalServer").map(({ args }) => args[2])).toEqual([
      "review-1",
      "review-2",
    ]);
  });

  it("goes back to the form when what changed can't be trusted, to the field it is about", async () => {
    const { user } = await openForm({
      ...mainWith([]).answers,
      reviewLocalServer: () => answered(review("review-1")),
      trustLocalServer: () =>
        answered({
          kind: "look_again",
          review: { kind: "refused", refusal: { reason: "folder_missing" } },
        }),
    });
    await fill(user, "node ./server.mjs");
    await check(user);
    await user.click(await screen.findByRole("button", { name: "Trust and start" }));
    expect(await screen.findByText("This folder isn’t there")).toBeTruthy();
    const folder = screen.getByRole("textbox", { name: "Folder it runs in" });
    await waitFor(() => expect(document.activeElement).toBe(folder));
  });

  it("sends one yes, and stays on the page until the tool's own page is there", async () => {
    const trusted = Promise.withResolvers<ConnectionsAnswer<LocalServerTrusted>>();
    const listed = Promise.withResolvers<undefined>();
    const { main, answers } = mainWith([]);
    const { user, callsTo } = await openForm({
      ...answers,
      getConnections: async () => {
        if (main.connections.length > 0) await listed.promise;
        return overviewOf(main.connections);
      },
      reviewLocalServer: () => answered(review("review-1")),
      trustLocalServer: () => trusted.promise,
    });
    await fill(user, "node ./server.mjs");
    await check(user);
    const yes = await screen.findByRole("button", { name: "Trust and start" });
    act(() => {
      yes.click();
      yes.click();
    });
    expect(callsTo("trustLocalServer")).toHaveLength(1);
    const change = screen.getByRole("button", { name: "Change the command" });
    expect(change).toHaveProperty("disabled", true);
    const connection = localConnection();
    main.connections = [connection];
    await act(async () => trusted.resolve(answered({ kind: "trusted", connection })));
    expect(change).toHaveProperty("disabled", true);
    await act(async () => listed.resolve(undefined));
    expect(await screen.findByRole("heading", { level: 1, name: "Design tokens" })).toBeTruthy();
  });

  it("says so when it has no answer about the projects", async () => {
    let isThere = false;
    const { user } = await openConnections({
      ...mainWith([]).answers,
      getConnectionProjects: () => (isThere ? answered(projects) : { status: "ended" }),
    });
    await user.click(screen.getByRole("button", { name: "Add unlisted app" }));
    await user.click(await screen.findByRole("tab", { name: "On this computer" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/^Zeke could not load this/);
    isThere = true;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("radio", { name: "Only in Checkout" })).toBeTruthy();
  });

  it("opens one window to choose the folder, and another only after it", async () => {
    let chosen = Promise.withResolvers<ConnectionsAnswer<string | null>>();
    const { user, callsTo } = await openForm({
      ...mainWith([]).answers,
      chooseLocalFolder: () => chosen.promise,
    });
    await fill(user, "node ./server.mjs");
    const choose = screen.getByRole("button", { name: "Choose the folder" });
    const look = screen.getByRole("button", { name: "Check the command" });
    act(() => {
      choose.click();
      choose.click();
    });
    await user.click(choose);
    expect(callsTo("chooseLocalFolder")).toHaveLength(1);
    // It would look at the folder that is about to go.
    expect(look).toHaveProperty("disabled", true);
    await act(async () => chosen.resolve(answered("~/projects/website")));
    const folder = screen.getByRole("textbox", { name: "Folder it runs in" });
    expect(folder).toHaveProperty("value", "~/projects/website");
    expect(look).toHaveProperty("disabled", false);
    chosen = Promise.withResolvers();
    await user.click(choose);
    expect(callsTo("chooseLocalFolder")).toHaveLength(2);
  });

  it("can't be changed while main looks at it, and sends only values it looked at", async () => {
    const looked = Promise.withResolvers<ConnectionsAnswer<LocalServerReviewed>>();
    const { user, callsTo } = await openForm({
      ...mainWith([]).answers,
      reviewLocalServer: () => looked.promise,
      trustLocalServer: () => ({ status: "error", message: "Not saved." }),
    });
    await fill(user, "node ./server.mjs");
    for (const name of ["DESIGN_API_KEY", "OTHER_KEY"]) {
      await addName(user, name);
      await user.click(await screen.findByRole("button", { name: `Add a value for ${name}` }));
      await user.type(screen.getByLabelText(`Value of ${name}`), secret);
    }
    await check(user);
    await user.type(screen.getByRole("textbox", { name: "Name" }), " 2");
    await user.type(screen.getByLabelText("Value of DESIGN_API_KEY"), "more");
    for (const name of ["Remove OTHER_KEY", "Add a name", "Choose the folder"]) {
      await user.click(screen.getByRole("button", { name }));
    }
    await user.click(screen.getByRole("radio", { name: "In every project" }));
    await user.click(screen.getByRole("tab", { name: "From a link" }));
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveProperty("value", "Design tokens");
    expect(screen.queryByRole("textbox", { name: "Name of the value" })).toBeNull();
    screen.getByRole("radio", { name: "Only in Checkout", checked: true });
    expect(callsTo("chooseLocalFolder")).toHaveLength(0);
    await act(async () => looked.resolve(answered(review("review-1"))));
    await user.click(await screen.findByRole("button", { name: "Trust and start" }));
    // Main looked at one of the two names only.
    expect(callsTo("trustLocalServer")[0]?.args[3]).toEqual({ DESIGN_API_KEY: secret });
  });

  it("keeps where agents can use it through a look at the command", async () => {
    const { user, callsTo } = await openForm({
      ...mainWith([]).answers,
      reviewLocalServer: () => answered(review("review-1")),
    });
    await fill(user, "node ./server.mjs");
    await user.click(screen.getByRole("radio", { name: "In every project" }));
    await check(user);
    await user.click(await screen.findByRole("button", { name: "Change the command" }));
    await screen.findByRole("radio", { name: "In every project", checked: true });
    await check(user);
    await screen.findByRole("button", { name: "Trust and start" });
    expect(callsTo("reviewLocalServer").map(({ args }) => args[2])).toMatchObject([
      { projectIds: null },
      { projectIds: null },
    ]);
  });

  it("is for every project only once the person says so, when theirs is gone", async () => {
    const { user, callsTo } = await backFromReview("Only in Checkout", answered([]));
    const every = await screen.findByRole("radio", { name: "In every project", checked: false });
    const again = screen.getByRole("button", { name: "Check the command" });
    expect(again).toHaveProperty("disabled", true);
    await user.click(every);
    await user.click(again);
    await screen.findByRole("button", { name: "Trust and start" });
    expect(callsTo("reviewLocalServer").map(({ args }) => args[2])).toMatchObject([
      { projectIds: ["p-checkout"] },
      { projectIds: null },
    ]);
  });

  it.each(["Only in Checkout", "In every project"])(
    "checks nothing while the projects can't be read (%s)",
    async (place) => {
      await backFromReview(place, { status: "ended" });
      await screen.findByText(/^Zeke could not load this/);
      expect(screen.getByRole("button", { name: "Check the command" })).toHaveProperty(
        "disabled",
        true,
      );
    },
  );

  it("lets the person check again when main never answered", async () => {
    let isThere = false;
    const { user } = await openForm({
      ...mainWith([]).answers,
      reviewLocalServer: () => {
        if (!isThere) throw new Error("No handler");
        return answered(review("review-1"));
      },
    });
    await fill(user, "node ./server.mjs");
    await check(user);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Zeke could not check that command. Try again in a moment.",
    );
    isThere = true;
    await check(user);
    expect(await screen.findByRole("button", { name: "Trust and start" })).toBeTruthy();
  });

  it("comes back to the form as it was, and says what main refused", async () => {
    let answer = review("review-1");
    const { user } = await openForm({
      ...mainWith([]).answers,
      reviewLocalServer: () => answered(answer),
    });
    await fill(user, "node ./server.mjs");
    await check(user);
    await user.click(await screen.findByRole("button", { name: "Change the command" }));
    const title = screen.getByRole("heading", { level: 1, name: "Add an app that isn’t listed" });
    await waitFor(() => expect(document.activeElement).toBe(title));
    const folder = screen.getByRole("textbox", { name: "Folder it runs in" });
    expect(folder).toHaveProperty("value", "~/projects/checkout");
    answer = { kind: "refused", refusal: { reason: "folder_missing" } };
    await check(user);
    expect(await screen.findByText("This folder isn’t there")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(folder));
    // Only passing through the command changes nothing of it.
    await user.click(screen.getByRole("textbox", { name: "Command" }));
    await user.click(folder);
    expect(screen.getByText("This folder isn’t there")).toBeTruthy();
    await user.type(folder, "/web");
    expect(screen.queryByText("This folder isn’t there")).toBeNull();
  });
});

describe("A tool that changed since it was trusted", () => {
  const changed: LocalServerDetails = {
    ...working,
    untrusted: {
      reviewId: "review-2",
      refusal: null,
      trustedAt: "2025-12-30T09:00:00.000Z",
      changedAt: new Date().toISOString(),
      differences: [
        { what: "options", before: "--read-only", now: "--allow-writes", editedAt: null },
      ],
      sheet,
    },
  };

  it("shows both sides, and asks again if it changed meanwhile", async () => {
    const { main, answers } = mainWith([localConnection({ status: "needs_trust" })], changed);
    let isSame = false;
    const { user, callsTo } = await openTool({
      ...answers,
      trustLocalServer: () => {
        if (!isSame) return answered({ kind: "look_again", review: review("review-3") });
        const connection = localConnection();
        main.connections = [connection];
        main.details = working;
        return answered({ kind: "trusted", connection });
      },
    });
    const table = await screen.findByRole("table");
    expect(
      within(table)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ).toEqual(["", "--read-only", "--allow-writes"]);
    expect(screen.getByText(/On this computer · stopped/)).toBeTruthy();
    const trust = screen.getByRole("button", { name: "Trust the new command" });
    await user.click(trust);
    expect((await screen.findByRole("alert")).textContent).toMatch(/^It changed again/);
    expect(callsTo("trustLocalServer")[0]?.args.slice(2)).toEqual(["review-2", {}]);
    isSame = true;
    await user.click(trust);
    await waitFor(() => expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull());
  });

  const again = answered<LocalServerTrusted>({ kind: "look_again", review: review("review-3") });
  const notSaved = { status: "error", message: "Zeke could not save that." } as const;

  /** The yes is given, and main takes its time. */
  const openTrusting = async () => {
    const trusted = Promise.withResolvers<ConnectionsAnswer<LocalServerTrusted>>();
    const opened = await openTool({
      ...mainWith([localConnection({ status: "needs_trust" })], changed).answers,
      readConnectionActivity: () => answered({ entries: [], next: null }),
      trustLocalServer: () => trusted.promise,
    });
    await opened.user.click(await screen.findByRole("button", { name: "Trust the new command" }));
    return { ...opened, trusted };
  };

  it.each(["Back to Connections", "Edit the command"])(
    "waits for the yes at “%s”, and stays when it didn't count",
    async (way) => {
      const { user, trusted } = await openTrusting();
      await user.click(screen.getByRole("button", { name: way }));
      expect(screen.getByRole("heading", { level: 1, name: "Design tokens" })).toBeTruthy();
      await act(async () => trusted.resolve(again));
      expect(screen.getByRole("heading", { level: 1, name: "Design tokens" })).toBeTruthy();
      expect(screen.getByRole("alert").textContent).toMatch(/^It changed again/);
    },
  );

  it("says over Activity, and after the page was left, that the yes didn't count", async () => {
    const { user, trusted } = await openTrusting();
    await user.click(screen.getByRole("tab", { name: "Activity" }));
    await act(async () => trusted.resolve(notSaved));
    expect(screen.getByRole("tab", { name: "Activity" }).ariaSelected).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe(notSaved.message);
    cleanup();

    const later = await openTrusting();
    const sections = screen.getByRole("navigation", { name: "Settings sections" });
    await later.user.click(within(sections).getByRole("button", { name: "Appearance" }));
    await act(async () => later.trusted.resolve(again));
    expect(
      within(screen.getByRole("main", { name: "Appearance" })).getByText(
        /^Your change to Design tokens wasn’t kept\. It changed again/,
      ),
    ).toBeTruthy();
  });

  it("says so when its script can't be shown, and sends one yes", async () => {
    const trusted = Promise.withResolvers<ConnectionsAnswer<LocalServerTrusted>>();
    const { user, callsTo } = await openTool({
      ...mainWith([localConnection({ status: "needs_trust" })], changed).answers,
      showLocalScript: () => ({ status: "ended" }),
      trustLocalServer: () => trusted.promise,
    });
    await user.click(await screen.findByRole("button", { name: "Show the script" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Zeke could not open that. Try again in a moment.",
    );
    const yes = screen.getByRole("button", { name: "Trust the new command" });
    await act(async () => {
      yes.click();
      yes.click();
    });
    expect(callsTo("trustLocalServer")).toHaveLength(1);
    // It is being trusted, so the page must not close as if it stayed off.
    const keepOff = screen.getByRole("button", { name: "Keep it off" });
    expect(keepOff).toHaveProperty("disabled", true);
    await act(async () => trusted.resolve({ status: "error", message: "Not saved." }));
    expect(keepOff).toHaveProperty("disabled", false);
  });

  it("can't be trusted while it is refused, and says why", async () => {
    await openTool(
      mainWith([localConnection({ status: "needs_trust" })], {
        ...changed,
        untrusted: {
          reviewId: null,
          refusal: { reason: "folder_missing" },
          trustedAt: null,
          changedAt: null,
          differences: [],
          sheet: null,
        },
      }).answers,
    );
    expect(await screen.findByText("Its folder is gone")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Trust/ })).toBeNull();
  });
});

describe("A tool that won't run", () => {
  it("offers no start once its projects are gone", async () => {
    await openTool(
      mainWith([localConnection({ tools: [], projectIds: ["p-gone"] })], {
        ...working,
        hasListed: false,
        trouble: { reason: "not_started", names: [], detail: null },
      }).answers,
    );
    expect(await screen.findByText("Design tokens didn’t start")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());
  });

  it("goes on saying why when another try fails at once, unless main couldn't try", async () => {
    let answer: ConnectionsAnswer<ConnectionEncoded> = answered(
      localConnection({ status: "unreachable" }),
    );
    const { user, callsTo } = await openTool({
      ...mainWith([localConnection({ status: "unreachable" })], {
        ...working,
        trouble: { reason: "missing_environment", names: ["DESIGN_API_KEY"], detail: null },
      }).answers,
      tryConnectionAgain: () => answer,
    });
    const again = await screen.findByRole("button", { name: "Try again" });
    await user.click(again);
    await waitFor(() => expect(again).toHaveProperty("disabled", false));
    expect(callsTo("tryConnectionAgain")).toHaveLength(1);
    expect(screen.getByText("It isn’t set on this computer.")).toBeTruthy();
    answer = { status: "error", message: "Zeke could not reach that." };
    await user.click(again);
    expect(await screen.findByText("Zeke could not reach that.")).toBeTruthy();
  });

  it("keeps the focus on its page when a button's own card goes, and takes it from nobody", async () => {
    const { main, answers } = mainWith([localConnection()], { ...working, isStarting: true });
    const stopping = Promise.withResolvers<ConnectionsAnswer<null>>();
    const { user } = await openTool({
      ...answers,
      tryConnectionAgain: () => {
        main.details = { ...working, isStarting: true };
        return answered(localConnection());
      },
      stopLocalServerStart: () => {
        main.details = { ...working, hasListed: false };
        return stopping.promise;
      },
    });
    const title = screen.getByRole("heading", { level: 1, name: "Design tokens" });
    await user.click(await screen.findByRole("button", { name: "Stop" }));
    await act(async () => stopping.resolve(answered(null)));
    const again = await screen.findByRole("button", { name: "Try again" });
    await waitFor(() => expect(document.activeElement).toBe(title));

    await user.click(again);
    const stop = await screen.findByRole("button", { name: "Stop" });
    await waitFor(() => expect(document.activeElement).toBe(title));
    const edit = screen.getByRole("button", { name: "Edit the command" });
    act(() => {
      stop.click();
      edit.focus();
    });
    await screen.findByRole("button", { name: "Try again" });
    expect(document.activeElement).toBe(edit);
  });

  it("says that it never ran, and not that it has nothing to offer", async () => {
    const { main, answers } = mainWith([localConnection({ tools: [] })], {
      ...working,
      hasListed: false,
    });
    const { user } = await openTool({
      ...answers,
      tryConnectionAgain: () => {
        main.details = { ...working, hasListed: false, isStarting: true };
        return answered(localConnection({ tools: [] }));
      },
    });
    expect(await screen.findByText("Design tokens isn’t running")).toBeTruthy();
    expect(screen.queryByText("This tool has nothing for agents to use.")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Starting Design tokens")).toBeTruthy();
  });

  it.each([
    ["never ran", null],
    ["failed", { reason: "not_started", names: [], detail: null }],
  ] as const)("offers no start in a workspace that doesn't have it (%s)", async (_, trouble) => {
    const elsewhere = { tools: [], workspaceIds: ["w-other"], projectIds: null };
    await openTool(
      mainWith([localConnection(elsewhere)], { ...working, hasListed: false, trouble }).answers,
    );
    expect(await screen.findByText("Not used in this workspace")).toBeTruthy();
    await screen.findByText("node ./tools/design-tokens.mjs");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("has a way on where a sign-in is missing that Zeke doesn't keep", async () => {
    const name = "GITHUB_PERSONAL_ACCESS_TOKEN";
    const { user } = await openTool(
      mainWith([localConnection({ status: "unreachable" })], {
        ...working,
        draft: { ...working.draft, environmentNames: [name] },
        values: [{ name, source: "missing", mayKeep: false }],
        trouble: { reason: "missing_environment", names: [name], detail: null },
      }).answers,
    );
    expect(await screen.findByText(`Design tokens needs ${name}`)).toBeTruthy();
    expect(screen.getByText(/Set it in the environment Zeke starts with/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add the value" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Edit command" }));
    expect(await screen.findByRole("textbox", { name: "Command" })).toBeTruthy();
  });

  it("can't have its command changed while it is being tried again", async () => {
    const tried = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const { user } = await openTool({
      ...mainWith([localConnection({ status: "unreachable" })], {
        ...working,
        trouble: { reason: "missing_environment", names: ["DESIGN_API_KEY"], detail: null },
      }).answers,
      tryConnectionAgain: () => tried.promise,
    });
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    const add = screen.getByRole("button", { name: "Add the value" });
    expect(add).toHaveProperty("disabled", true);
    await act(async () => tried.resolve(answered(localConnection({ status: "unreachable" }))));
    await waitFor(() => expect(add).toHaveProperty("disabled", false));
  });

  it("shows what hides in its command and in what a tool says of itself", async () => {
    const { user } = await openTool(
      mainWith(
        [
          localConnection({
            tools: [fakeTool("read_tokens", "read", { description: "Reads\u202e all" })],
          }),
        ],
        { ...working, draft: { ...working.draft, commandLine: "node ./a\u200b.mjs" } },
      ).answers,
    );
    expect(await screen.findByText("node ./a[U+200B].mjs")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /^Look things up/ }));
    expect(screen.getByText("Reads[U+202E] all")).toBeTruthy();
  });

  it("shows its last words, and that it starts once tried again", async () => {
    const { main, answers } = mainWith([localConnection({ status: "unreachable" })], {
      ...working,
      trouble: {
        reason: "keeps_failing",
        names: [],
        detail: "Error:\u202e no such port\n\tat start",
      },
    });
    const { user, callsTo } = await openTool({
      ...answers,
      tryConnectionAgain: () => {
        main.details = { ...working, isStarting: true };
        // Main answers once the start is under way, so with how it was before.
        return answered(localConnection({ status: "unreachable" }));
      },
      stopLocalServerStart: () => {
        main.details = working;
        return answered(null);
      },
    });
    await user.click(await screen.findByRole("button", { name: "Show its last words" }));
    const lastWords = screen.getByText(/no such port/);
    expect(lastWords.textContent).toBe("Error:[U+202E] no such port\n\tat start");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Starting Design tokens")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(screen.queryByText("Starting Design tokens")).toBeNull());
    expect(callsTo("stopLocalServerStart")).toHaveLength(1);
  });

  it("is starting in the list too, and hasn't failed again until that is over", async () => {
    const stopped = localConnection({ status: "unreachable" });
    const failed: LocalServerDetails = {
      ...working,
      trouble: { reason: "not_started", names: [], detail: null },
    };
    const { main, answers } = mainWith([stopped], failed);
    const { zeke, user } = await openConnections({
      ...answers,
      tryConnectionAgain: () => {
        main.details = { ...failed, isStarting: true };
        return answered(stopped);
      },
    });
    const changed = () =>
      act(async () => zeke.pushConnectionsNotice({ kind: "changed", ...scope }));
    await user.click(screen.getByRole("tab", { name: /^Connected/ }));
    const again = await screen.findByRole("button", { name: "Try Design tokens again" });
    await user.click(again);
    expect(await screen.findByText(/Starting\. The first start can take a minute\.$/)).toBeTruthy();
    expect(screen.queryByText("Design tokens still didn’t answer.")).toBeNull();
    expect(again).toHaveProperty("disabled", true);

    main.details = failed;
    await changed();
    expect(await screen.findByText("Design tokens still didn’t answer.")).toBeTruthy();
    expect(again).toHaveProperty("disabled", false);

    await user.click(again);
    await screen.findByText(/Starting\. The first start/);
    main.connections = [localConnection()];
    main.details = working;
    await changed();
    await waitFor(() => expect(screen.queryByRole("group", { name: "Needs you" })).toBeNull());
    expect(screen.queryByRole("button", { name: "Try Design tokens again" })).toBeNull();
    expect(screen.queryByText("Design tokens still didn’t answer.")).toBeNull();
  });

  it.each([
    ["while it starts", true],
    ["as main answers", false],
  ])("is not starting any more in the list once it waits for a look (%s)", async (_, isSlow) => {
    const stopped = localConnection({ status: "unreachable" });
    const changed = localConnection({ status: "needs_trust" });
    const { main, answers } = mainWith([stopped], working);
    const { zeke, user } = await openConnections({
      ...answers,
      tryConnectionAgain: () => {
        main.details = { ...working, isStarting: true };
        if (!isSlow) main.connections = [changed];
        return answered(stopped);
      },
    });
    const tell = () => act(async () => zeke.pushConnectionsNotice({ kind: "changed", ...scope }));
    await user.click(screen.getByRole("tab", { name: /^Connected/ }));
    await user.click(await screen.findByRole("button", { name: "Try Design tokens again" }));
    if (isSlow) {
      await screen.findByText(/Starting\. The first start/);
      main.connections = [changed];
      await tell();
    }
    expect(await screen.findByRole("button", { name: "Review Design tokens" })).toBeTruthy();
    await act(async () => {});
    expect(screen.queryByText(/Starting/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    // Out of reach once more, which nobody has tried to change yet.
    main.connections = [stopped];
    main.details = working;
    await tell();
    await screen.findByRole("button", { name: "Try Design tokens again" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("has details only of the one that is asked for, and as they are now", async () => {
    const late = Promise.withResolvers<ConnectionsAnswer<LocalServerDetails>>();
    const starting = { ...working, isStarting: true };
    let answer: () =>
      ConnectionsAnswer<LocalServerDetails> | Promise<ConnectionsAnswer<LocalServerDetails>> = () =>
      answered(starting);
    const zeke = stubZeke({ connections: { readLocalServer: () => answer() } });
    const first: { id: string | null } = { id: "one" };
    const { result, rerender } = renderHook(
      ({ id }: typeof first) => useLocalServerDetails(scope, id, 1),
      { initialProps: first },
    );
    await waitFor(() => expect(result.current.details).toEqual(starting));
    const { reload } = result.current;
    answer = () => late.promise;
    const reloaded = reload();
    rerender({ id: null });
    expect(result.current.details).toBeUndefined();
    await act(async () => {
      late.resolve(answered(starting));
      // Whoever waited for it goes on.
      await reloaded;
      await reload();
    });
    expect(result.current.details).toBeUndefined();

    answer = () => answered(working);
    rerender({ id: "one" });
    expect(result.current.details).toBeUndefined();
    await waitFor(() => expect(result.current.details).toEqual(working));
    expect(zeke.connectionCalls).toHaveLength(3);
  });

  it("changes the command through the same review", async () => {
    const { user, callsTo } = await openTool({
      ...mainWith([localConnection()]).answers,
      reviewLocalServer: () => answered(review("review-4")),
    });
    await user.click(await screen.findByRole("button", { name: "Edit the command" }));
    const command = await screen.findByRole("textbox", { name: "Command" });
    await user.type(command, " --verbose");
    await check(user);
    await screen.findByRole("button", { name: "Trust and start" });
    expect(callsTo("reviewLocalServer")[0]?.args[2]).toMatchObject({
      kind: "change",
      connectionId: "connection-tokens",
      commandLine: "node ./tools/design-tokens.mjs --verbose",
    });
    await user.click(screen.getByRole("button", { name: "Keep it as it was" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Design tokens" })).toBeTruthy();
  });
});

describe("The projects of a connection", () => {
  it("can be asked for again when they could not be read", async () => {
    let isBroken = true;
    const { user } = await openTool({
      ...mainWith([localConnection()]).answers,
      getConnectionProjects: () =>
        isBroken ? { status: "error", message: "Zeke could not load that." } : answered(projects),
    });
    expect(await screen.findByText("Zeke could not load that.")).toBeTruthy();
    isBroken = false;
    await user.click(screen.getByRole("button", { name: "Try again to load projects" }));
    expect(await screen.findByText("Checkout only")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Change projects" })).toBeTruthy();
  });

  it("show as they are now once the person leaves the command as it was", async () => {
    const { main, answers } = mainWith([localConnection()]);
    const { zeke, user } = await openTool(answers);
    expect(await screen.findByText("Checkout only")).toBeTruthy();
    await user.click(await screen.findByRole("button", { name: "Edit the command" }));
    await screen.findByRole("textbox", { name: "Command" });
    main.connections = [localConnection({ projectIds: ["p-website"] })];
    await act(async () => zeke.pushConnectionsNotice({ kind: "changed", ...scope }));
    await user.click(screen.getByRole("button", { name: "Back to Design tokens" }));
    expect(await screen.findByText("Website only")).toBeTruthy();
    expect(screen.queryByText("Checkout only")).toBeNull();
  });

  it("narrows an app to some projects, at least one", async () => {
    const { main, answers } = mainWith([fakeConnection()]);
    const { user } = await openTool(answers, "Linear");
    expect(await screen.findByText("Every project, and threads without one")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Change projects" }));
    const dialog = await screen.findByRole("dialog", { name: "Where can agents use Linear?" });
    await user.click(within(dialog).getByRole("radio", { name: "Only these projects" }));
    const save = within(dialog).getByRole("button", { name: "Save" });
    expect(save.ariaDisabled).toBe("true");
    await user.click(save);
    expect(main.connections[0]?.projectIds).toBeNull();
    await user.click(within(dialog).getByRole("checkbox", { name: "Checkout" }));
    await user.click(within(dialog).getByRole("checkbox", { name: "Website" }));
    await user.click(save);
    expect(await screen.findByText("Checkout and Website")).toBeTruthy();
    expect(main.connections[0]?.projectIds).toEqual(["p-checkout", "p-website"]);
  });

  it("doesn't ask to pick a project where there is none", async () => {
    const { user } = await openTool({
      ...mainWith([localConnection({ projectIds: [] })]).answers,
      getConnectionProjects: () => answered([]),
    });
    await user.click(await screen.findByRole("button", { name: "Change projects" }));
    const dialog = await screen.findByRole("dialog", { name: /^Where can agents use/ });
    expect(within(dialog).getByText("There are no projects here to pick from yet.")).toBeTruthy();
    expect(within(dialog).queryByText("Pick at least one.")).toBeNull();
    await user.click(within(dialog).getByRole("radio", { name: /^Every project/ }));
    expect(within(dialog).getByRole("button", { name: "Save" })).toHaveProperty("disabled", false);
  });

  it("says that a tool without a project left is used nowhere", async () => {
    await openTool(mainWith([localConnection({ projectIds: [] })]).answers);
    expect(await screen.findByText(/^None\. Agents can’t use it/)).toBeTruthy();
  });
});

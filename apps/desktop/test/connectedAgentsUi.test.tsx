// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectedAgentDmEncoded, ConnectedAgentEncoded } from "../src/connectedAgentsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { addAgentApps, addAgentSteps } from "../src/renderer/lib/addAgentSteps.ts";
import {
  connectedWords,
  lastUsedWords,
  openDmWords,
  placesInShort,
} from "../src/renderer/lib/connectedAgentWords.ts";
import {
  done,
  type FakeConnectedAgentsOptions,
  fakeAgent,
  fakeAgentDetails,
  fakeAgentList,
  fakeWorkspaceSwitch,
} from "./fakeConnectedAgents.ts";
import { adaAccount, emptyView, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const fernhill = { id: "w-fernhill", name: "Fernhill Labs", role: "owner" } as const;
const marlow = { id: "w-marlow", name: "Marlow Studio", role: "member" } as const;

const workspaces: WorkspacesViewEncoded = {
  _tag: "WorkspacesView",
  accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [fernhill, marlow] }],
  selected: { accountId: adaAccount.id, workspaceId: fernhill.id },
  notice: null,
};
const view = { ...emptyView, accounts: [adaAccount] };

const place = (
  { id, name }: { id: string; name: string },
  more: Partial<ConnectedAgentEncoded["workspaces"][number]> = {},
) => ({ id, name, turnedOff: false, allowed: false, mustAllowAgain: false, ...more });

const claudeCode = fakeAgent({
  workspaces: [place(fernhill, { allowed: true }), place(marlow)],
});

const dmWith = (id: string, name: string, isOpen = false): ConnectedAgentDmEncoded => ({
  id,
  people: [
    { userId: adaAccount.id, name: "Ada", image: null, isInWorkspace: true },
    { userId: `u-${id}`, name, image: null, isInWorkspace: true },
  ],
  slackPeople: [],
  isOpen,
});

const dmsIn = (workspaceId: string, conversations: ReadonlyArray<ConnectedAgentDmEncoded>) => ({
  workspaceId,
  conversations,
});

type Options = NonNullable<FakeConnectedAgentsOptions["connectedAgents"]>;

const openSettings = async (connectedAgents: Options | undefined) => {
  const zeke = stubZeke({
    view,
    workspaces,
    ...(connectedAgents === undefined ? {} : { connectedAgents }),
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole("heading", { level: 2, name: fernhill.name });
  act(() => zeke.pushOpenSettings("general"));
  const sections = await screen.findByRole("navigation", { name: "Settings sections" });
  return { zeke, user, sections };
};

const openSection = async (connectedAgents: Options) => {
  const opened = await openSettings(connectedAgents);
  await opened.user.click(
    await within(opened.sections).findByRole("button", { name: "Connected agents" }),
  );
  await screen.findByRole("button", { name: "Add an agent" });
  return opened;
};

/** One agent, whose saved state the calls change as the server would. */
const serverWith = (
  first: ConnectedAgentEncoded,
  dms: ReturnType<typeof fakeAgentDetails>["dms"] = [],
) => {
  const server = { agent: first, dms, ended: false };
  const ended = { status: "ended" } as const;
  const answers = {
    listConnectedAgents: () => done(fakeAgentList(server.ended ? [] : [server.agent])),
    readConnectedAgent: () =>
      server.ended ? ended : done(fakeAgentDetails(server.agent, server.dms)),
    setConnectedAgentAccess: (_account, _agent, access) => {
      if (server.ended) return ended;
      server.agent = { ...server.agent, ...access };
      return done(server.agent);
    },
    setConnectedAgentDm: (_account, _agent, _workspace, _dm, isOpen) =>
      server.ended ? ended : done(isOpen),
    disconnectConnectedAgent: () => {
      server.ended = true;
      return done(null);
    },
  } satisfies Options;
  return { server, answers };
};

const openAgent = async (answers: Options) => {
  const opened = await openSection(answers);
  await opened.user.click(screen.getByRole("button", { name: /^Claude Code/ }));
  await screen.findByRole("main", { name: "Claude Code" });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Choose DMs" }).ariaDisabled).not.toBe("true"),
  );
  return opened;
};

describe("Settings without connected agents on the server", () => {
  it("lists no section, shows no switch, and says nothing about it", async () => {
    const { zeke, user, sections } = await openSettings(undefined);
    await waitFor(() => expect(zeke.connectedAgentCalls.length).toBeGreaterThan(0));
    expect(within(sections).queryByRole("button", { name: "Connected agents" })).toBeNull();
    act(() => zeke.pushOpenSettings("connected-agents"));
    expect(await screen.findByRole("main", { name: "General" })).toBeTruthy();
    await user.click(within(sections).getByRole("button", { name: "Workspace" }));
    await screen.findByText("Danger zone");
    expect(screen.queryByRole("switch", { name: "Allow connected agents" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("lists the section once the server answers after all", async () => {
    let reachable = false;
    const { zeke, sections } = await openSettings({
      listConnectedAgents: () =>
        reachable ? done(fakeAgentList([])) : { status: "error", message: "No server." },
    });
    expect(within(sections).queryByRole("button", { name: "Connected agents" })).toBeNull();
    reachable = true;
    act(() => zeke.pushOpenSettings("connected-agents"));
    const page = await screen.findByRole("main", { name: "Connected agents" });
    await userEvent.setup().click(await within(page).findByRole("button", { name: "Try again" }));
    expect(await within(page).findByText("No agents connected yet.")).toBeTruthy();
    expect(within(sections).getByRole("button", { name: "Connected agents" })).toBeTruthy();
  });
});

describe("An account that is being checked", () => {
  it("is asked about once it is signed in, with no false alarm before", async () => {
    const zeke = stubZeke({
      view: { ...view, accounts: [{ ...adaAccount, status: "checking" }] },
      workspaces,
      connectedAgents: { listConnectedAgents: () => done(fakeAgentList([])) },
    });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: fernhill.name });
    act(() => zeke.pushOpenSettings("connected-agents"));
    const page = await screen.findByRole("main", { name: "Connected agents" });
    expect(await within(page).findByText("Loading…")).toBeTruthy();
    expect(zeke.connectedAgentCalls).toEqual([]);
    act(() => zeke.push(view));
    expect(await within(page).findByText("No agents connected yet.")).toBeTruthy();
  });
});

describe("The list of connected agents", () => {
  it("shows the first agent when the person comes back from connecting it", async () => {
    let agents: ReadonlyArray<ConnectedAgentEncoded> = [];
    await openSection({ listConnectedAgents: () => done(fakeAgentList(agents)) });
    expect(screen.getByText("No agents connected yet.")).toBeTruthy();
    agents = [claudeCode];
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(await screen.findByRole("button", { name: /^Claude Code/ })).toBeTruthy();
  });

  it("says what each does, where and when, and that an app is not verified", async () => {
    const other = fakeAgent({
      id: "agent-notes",
      name: "Unverified app",
      verified: { kind: "self-registered" },
      canSend: false,
      canEdit: false,
      lastUsedAt: null,
      allWorkspaces: true,
      workspaces: [place(fernhill, { mustAllowAgain: true }), place(marlow, { allowed: true })],
    });
    await openSection({ listConnectedAgents: () => done(fakeAgentList([claudeCode, other])) });
    const [first, second] = screen
      .getAllByRole("listitem")
      .map((item) => item.textContent)
      .filter((text) => text.includes("Reads"));
    expect(first).toBe("Claude CodeReads, sends and editsFernhill Labs4 min ago");
    expect(second).toBe(
      "Unverified appNot verifiedReads · Allow it again in Fernhill LabsAll workspacesNot used yet",
    );
  });

  it("offers to add one when there is none, with what each app needs", async () => {
    const written: Array<string> = [];
    const { user } = await openSection({ listConnectedAgents: () => done(fakeAgentList([])) });
    vi.spyOn(navigator.clipboard, "writeText").mockImplementation((text) => {
      written.push(text);
      return Promise.resolve();
    });
    await user.click(screen.getByRole("button", { name: "Add an agent" }));
    const dialog = await screen.findByRole("dialog", { name: "Add an agent" });
    expect(
      within(dialog)
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual(["Claude Code", "Codex", "Cursor", "Claude", "ChatGPT", "Other"]);
    await user.click(within(dialog).getByRole("button", { name: "Copy command" }));
    await user.click(within(dialog).getByRole("tab", { name: "Claude" }));
    await user.click(await within(dialog).findByRole("button", { name: "Copy address" }));
    expect(written).toEqual([
      "claude mcp add --transport http --scope user zeke https://zeke.example.com/mcp",
      "https://zeke.example.com/mcp",
    ]);
  });
});

describe("One connected agent", () => {
  it("takes the focus, and gives it back to its row", async () => {
    const { answers } = serverWith(claudeCode);
    const { user } = await openAgent(answers);
    expect(document.activeElement?.textContent).toBe("Claude Code");
    await user.click(screen.getByRole("button", { name: "Back to Connected agents" }));
    expect(document.activeElement?.textContent).toContain("Reads, sends and edits");
  });

  it("changes one setting, and goes back when it is refused", async () => {
    const { answers } = serverWith(claudeCode);
    const { zeke, user } = await openAgent({
      ...answers,
      setConnectedAgentAccess: (_account, _agent, access) =>
        access.canEdit === undefined
          ? answers.setConnectedAgentAccess(_account, _agent, access)
          : { status: "error", message: "Zeke could not save that." },
    });
    const send = screen.getByRole("switch", { name: "Send messages" });
    await user.click(send);
    expect(send.ariaChecked).toBe("false");
    await user.click(
      screen.getByRole("switch", { name: "Create and edit in Spaces and Personal" }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe("Zeke could not save that.");
    expect(
      screen.getByRole("switch", { name: "Create and edit in Spaces and Personal" }).ariaChecked,
    ).toBe("true");
    expect(send.ariaChecked).toBe("false");
    expect(
      zeke.connectedAgentCalls
        .filter((call) => call.name === "setConnectedAgentAccess")
        .map((call) => call.args),
    ).toEqual([
      [adaAccount.id, claudeCode.id, { canSend: false, placesSeen: claudeCode.placesSeen }],
      [adaAccount.id, claudeCode.id, { canEdit: false, placesSeen: claudeCode.placesSeen }],
    ]);
  });

  it("offers to ask again when its DMs did not load", async () => {
    const { answers } = serverWith(claudeCode, [dmsIn(fernhill.id, [dmWith("dm-jonah", "Jonah")])]);
    let reachable = false;
    const { user } = await openSection({
      ...answers,
      readConnectedAgent: () =>
        reachable ? answers.readConnectedAgent() : { status: "error", message: "No server." },
    });
    await user.click(screen.getByRole("button", { name: /^Claude Code/ }));
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(screen.queryByRole("button", { name: "Choose DMs" })).toBeNull();
    reachable = true;
    await user.click(again);
    expect(await screen.findByRole("button", { name: "Choose DMs" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("opens DMs one by one, found by name", async () => {
    const { answers } = serverWith(claudeCode, [
      dmsIn(fernhill.id, [
        dmWith("dm-priya", "Priya Raman"),
        dmWith("dm-jonah", "Jonah Park", true),
      ]),
    ]);
    const { zeke, user } = await openAgent(answers);
    expect(screen.getByText("Jonah Park, in Fernhill Labs")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Choose DMs" }));
    const dialog = await screen.findByRole("dialog", { name: "DMs Claude Code can read" });
    expect(
      within(dialog).getByText(
        "It can read everything in a DM you turn on, older messages too. While “Send messages” is on, it can send there as you.",
      ),
    ).toBeTruthy();
    expect(
      within(dialog)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["JJonah Park", "PPriya Raman"]);
    await user.type(within(dialog).getByRole("searchbox", { name: "Search DMs" }), "pri");
    expect(within(dialog).queryByRole("switch", { name: "Jonah Park" })).toBeNull();
    await user.click(within(dialog).getByRole("switch", { name: "Priya Raman" }));
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Priya Raman and Jonah Park, in Fernhill Labs")).toBeTruthy();
    expect(zeke.connectedAgentCalls.at(-1)).toEqual({
      name: "setConnectedAgentDm",
      args: [adaAccount.id, claudeCode.id, fernhill.id, "dm-priya", true],
    });
  });

  it("allows a workspace again only when the person does", async () => {
    const waiting = fakeAgent({
      allWorkspaces: true,
      workspaces: [place(fernhill, { mustAllowAgain: true }), place(marlow, { allowed: true })],
    });
    const { server, answers } = serverWith(waiting);
    const { zeke, user } = await openAgent({
      ...answers,
      setConnectedAgentWorkspaces: () => {
        server.agent = {
          ...waiting,
          workspaces: [place(fernhill, { allowed: true }), place(marlow, { allowed: true })],
        };
        return done(server.agent);
      },
    });
    await user.click(screen.getByRole("button", { name: "Allow in Fernhill Labs" }));
    await waitFor(() => expect(screen.queryByText("Allow it again in Fernhill Labs")).toBeNull());
    expect(
      zeke.connectedAgentCalls.find((call) => call.name === "setConnectedAgentWorkspaces")?.args,
    ).toEqual([adaAccount.id, waiting.id, { allowAgain: [fernhill.id], seen: waiting.seen }]);
  });

  it("refuses workspaces chosen from what is out of date, and shows what is so now", async () => {
    const { server, answers } = serverWith(claudeCode);
    const message = "Something changed in that workspace meanwhile. Here is how it is now.";
    const { zeke, user } = await openAgent({
      ...answers,
      setConnectedAgentWorkspaces: (_account, _agent, { seen }) =>
        seen === server.agent.seen ? done(server.agent) : { status: "changed", message },
    });
    await user.click(screen.getByRole("button", { name: "Change workspaces" }));
    const dialog = await screen.findByRole("dialog", { name: "Where Claude Code works" });
    // An admin turns agents off and on in Fernhill while this is open.
    server.agent = {
      ...claudeCode,
      seen: "seen-2",
      workspaces: [place(fernhill, { mustAllowAgain: true }), place(marlow)],
    };
    await user.click(within(dialog).getByRole("checkbox", { name: "Marlow Studio" }));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(message);
    const again = await within(dialog).findByText(
      "Agents were turned off and on again here. Tick it to allow it again.",
    );
    expect(again).toBeTruthy();
    const fernhillBox = within(dialog).getByRole("checkbox", { name: "Fernhill Labs" });
    expect(fernhillBox.ariaChecked).toBe("false");

    await user.click(fernhillBox);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      zeke.connectedAgentCalls
        .filter((call) => call.name === "setConnectedAgentWorkspaces")
        .map((call) => call.args[2]),
    ).toEqual([
      { workspaces: [fernhill.id, marlow.id], allowAgain: [], seen: "seen-1" },
      { workspaces: [fernhill.id], allowAgain: [fernhill.id], seen: "seen-2" },
    ]);
  });

  it("asks before it disconnects, and says when it had ended already", async () => {
    const { server, answers } = serverWith(claudeCode);
    const { user } = await openAgent(answers);
    await user.click(screen.getByRole("button", { name: "Disconnect" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Disconnect Claude Code?" });
    expect(server.ended).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    expect(await screen.findByText("Claude Code is disconnected.")).toBeTruthy();
    expect(screen.getByText("No agents connected yet.")).toBeTruthy();
  });

  it("does not say it is disconnected when the server no longer has them", async () => {
    const { answers } = serverWith(claudeCode);
    let isOff = false;
    const { user } = await openAgent({
      ...answers,
      listConnectedAgents: () => (isOff ? { status: "off" } : answers.listConnectedAgents()),
      disconnectConnectedAgent: () => ({ status: "off" }),
    });
    isOff = true;
    await user.click(screen.getByRole("button", { name: "Disconnect" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Disconnect Claude Code?" });
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    expect(await screen.findByRole("main", { name: "General" })).toBeTruthy();
    expect(screen.queryByText("Claude Code is disconnected.")).toBeNull();
  });

  it("goes back to the list when it ended meanwhile", async () => {
    const { server, answers } = serverWith(claudeCode);
    const { user } = await openAgent(answers);
    server.ended = true;
    await user.click(screen.getByRole("switch", { name: "Send messages" }));
    expect(await screen.findByText("Claude Code is not connected any more.")).toBeTruthy();
    expect(screen.getByRole("main", { name: "Connected agents" })).toBeTruthy();
  });
});

describe("The workspace's switch", () => {
  it("asks before turning them off for people, and names nobody", async () => {
    let enabled = true;
    const { user, sections } = await openSettings({
      listConnectedAgents: () => done(fakeAgentList([])),
      readWorkspaceConnectedAgents: () => done(fakeWorkspaceSwitch(enabled, 6)),
      setWorkspaceConnectedAgents: (_account, _workspace, change) => {
        enabled = change.enabled;
        return done(fakeWorkspaceSwitch(enabled, 0));
      },
    });
    await user.click(within(sections).getByRole("button", { name: "Workspace" }));
    const toggle = await screen.findByRole("switch", { name: "Allow connected agents" });
    await waitFor(() => expect(toggle.ariaDisabled).not.toBe("true"));
    await user.click(toggle);
    const dialog = await screen.findByRole("alertdialog", { name: "Turn off connected agents?" });
    expect(dialog.textContent).toContain(
      "6 people use one in Fernhill Labs. All of them stop working here now. If you turn this on again, people have to allow this workspace again.",
    );
    expect(enabled).toBe(true);
    await user.click(within(dialog).getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(toggle.ariaChecked).toBe("false"));
    await user.click(toggle);
    await waitFor(() => expect(toggle.ariaChecked).toBe("true"));
    expect(enabled).toBe(true);
  });
});

/** The switch turned on where Claude Code worked before; `allow` answers its Allow. */
const turnOnAgain = async (allow: Options["setConnectedAgentWorkspaces"]) => {
  const server = { enabled: false, isAllowed: false };
  const waits = () =>
    fakeAgent({
      seen: server.enabled ? "seen-on" : "seen-off",
      workspaces: [
        place(fernhill, {
          turnedOff: !server.enabled,
          allowed: server.isAllowed,
          mustAllowAgain: !server.isAllowed,
        }),
      ],
    });
  const elsewhere = fakeAgent({
    id: "agent-codex",
    name: "Codex",
    workspaces: [place(fernhill), place(marlow, { mustAllowAgain: true })],
  });
  const opened = await openSettings({
    listConnectedAgents: () => done(fakeAgentList([waits(), elsewhere])),
    readWorkspaceConnectedAgents: () => done(fakeWorkspaceSwitch(server.enabled, 0)),
    setWorkspaceConnectedAgents: (_account, _workspace, change) => {
      server.enabled = change.enabled;
      return done(fakeWorkspaceSwitch(server.enabled, 0));
    },
    ...(allow === undefined ? {} : { setConnectedAgentWorkspaces: allow }),
  });
  const { user, sections } = opened;
  await user.click(within(sections).getByRole("button", { name: "Workspace" }));
  const toggle = await screen.findByRole("switch", { name: "Allow connected agents" });
  expect(screen.queryByText("Claude Code is waiting for you")).toBeNull();
  await user.click(toggle);
  const button = await screen.findByRole("button", {
    name: "Allow Claude Code in Fernhill Labs",
  });
  expect(screen.queryByText("Codex is waiting for you")).toBeNull();
  return { ...opened, server, button };
};

const unverified = (id: string, host: string, canSend: boolean) =>
  fakeAgent({
    id,
    name: "Unverified app",
    verified: { kind: "published", host },
    canSend,
    workspaces: [place(fernhill, { mustAllowAgain: true })],
  });

describe("The workspace's switch, turned on again", () => {
  it("lets the person allow their own waiting agent right there", async () => {
    const { server, zeke, user, button } = await turnOnAgain(() => {
      server.isAllowed = true;
      return done(fakeAgent({ workspaces: [place(fernhill, { allowed: true })] }));
    });
    await user.click(button);
    await waitFor(() => expect(screen.queryByText("Claude Code is waiting for you")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Connected agents" }));
    expect(
      zeke.connectedAgentCalls
        .filter((call) => call.name === "setConnectedAgentWorkspaces")
        .map((call) => call.args.slice(1)),
    ).toEqual([["agent-claude-code", { allowAgain: [fernhill.id], seen: "seen-on" }]]);
  });

  it("keeps it waiting, and says why, when it was not allowed", async () => {
    const { user, button } = await turnOnAgain(() => ({ status: "error", message: "No server." }));
    await user.click(button);
    expect(await screen.findByText("No server.")).toBeTruthy();
    expect(screen.getByText("Claude Code is waiting for you")).toBeTruthy();
  });

  it("never looks allowed when someone turned the switch off meanwhile", async () => {
    const { server, user, button } = await turnOnAgain(() => {
      server.enabled = false;
      return { status: "changed", message: "Something changed." };
    });
    await user.click(button);
    await waitFor(() => expect(screen.queryByText("Claude Code is waiting for you")).toBeNull());
    expect(screen.getByText("Something changed.")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Allow connected agents" }).ariaChecked).toBe(
      "false",
    );
  });

  it("tells two waiting apps of one name apart", async () => {
    const { zeke, user, sections } = await openSettings({
      listConnectedAgents: () =>
        done(
          fakeAgentList([
            unverified("agent-one", "one.example.com", true),
            unverified("agent-two", "two.example.com", false),
          ]),
        ),
      readWorkspaceConnectedAgents: () => done(fakeWorkspaceSwitch(true, 0)),
      setConnectedAgentWorkspaces: () => ({ status: "error", message: "No server." }),
    });
    await user.click(within(sections).getByRole("button", { name: "Workspace" }));
    const buttons = await screen.findAllByRole("button", {
      name: "Allow Unverified app in Fernhill Labs",
    });
    const described = buttons.map(
      (button) =>
        document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent,
    );
    expect(described[0]).toContain("Reads, sends and edits");
    expect(described[0]).toContain("one.example.com");
    expect(described[1]).toContain("Reads and edits");
    expect(described[1]).toContain("two.example.com");
    await user.click(screen.getByRole("button", { description: /two\.example\.com/u }));
    expect(
      zeke.connectedAgentCalls.find((call) => call.name === "setConnectedAgentWorkspaces")?.args[1],
    ).toBe("agent-two");
  });

  it("says so when the agent was disconnected meanwhile", async () => {
    const { user, button } = await turnOnAgain(() => ({ status: "ended" }));
    await user.click(button);
    expect(await screen.findByText("Claude Code is not connected any more.")).toBeTruthy();
  });
});

describe("The workspace's switch, once more people use an agent than it said", () => {
  it("asks first after all, and again when that changed under the question", async () => {
    let shown = 0;
    let using = 1;
    let enabled = true;
    const { zeke, user, sections } = await openSettings({
      listConnectedAgents: () => done(fakeAgentList([])),
      readWorkspaceConnectedAgents: () => done(fakeWorkspaceSwitch(enabled, shown)),
      setWorkspaceConnectedAgents: (_account, _workspace, change) => {
        if (!change.enabled && change.people < using) {
          shown = using;
          return { status: "changed", message: "Something changed." };
        }
        enabled = change.enabled;
        return done(fakeWorkspaceSwitch(enabled, 0));
      },
    });
    await user.click(within(sections).getByRole("button", { name: "Workspace" }));
    const toggle = await screen.findByRole("switch", { name: "Allow connected agents" });
    await user.click(toggle);
    const dialog = await screen.findByRole("alertdialog", { name: "Turn off connected agents?" });
    expect(dialog.textContent).toContain("1 person uses one in Fernhill Labs.");
    using = 3;
    await user.click(within(dialog).getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(dialog.textContent).toContain("3 people use one"));
    expect(enabled).toBe(true);
    await user.click(within(dialog).getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(enabled).toBe(false));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(
      zeke.connectedAgentCalls
        .filter((call) => call.name === "setWorkspaceConnectedAgents")
        .map((call) => call.args[2]),
    ).toEqual([0, 1, 3].map((people) => ({ enabled: false, people })));
  });
});

describe("The workspace's switch without an answer", () => {
  it("is not drawn as on, and goes away when the server no longer has them", async () => {
    let answer: "error" | "off" = "error";
    const { user, sections } = await openSettings({
      listConnectedAgents: () => (answer === "off" ? { status: "off" } : done(fakeAgentList([]))),
      readWorkspaceConnectedAgents: () =>
        answer === "off" ? { status: "off" } : { status: "error", message: "No server." },
    });
    await user.click(within(sections).getByRole("button", { name: "Workspace" }));
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(screen.queryByRole("switch", { name: "Allow connected agents" })).toBeNull();
    answer = "off";
    await user.click(again);
    await waitFor(() => expect(screen.queryByText("Allow connected agents")).toBeNull());
  });
});

describe("The words", () => {
  const now = new Date(2026, 11, 30, 12, 0).getTime();
  const ago = (ms: number) => new Date(now - ms).toISOString();
  const hour = 3_600_000;

  it("say when an agent was used", () => {
    expect(
      [10_000, 4 * 60_000, hour, 5 * hour, 20 * hour, 72 * hour, 21 * 24 * hour].map((ms) =>
        lastUsedWords(ago(ms), now),
      ),
    ).toEqual([
      "Just now",
      "4 min ago",
      "1 hour ago",
      "5 hours ago",
      "Yesterday",
      "3 days ago",
      "3 weeks ago",
    ]);
    expect(
      connectedWords(fakeAgent({ connectedAt: ago(hour), lastUsedAt: ago(4 * 60_000) }), now),
    ).toBe("Connected on 30 December · used 4 min ago");
  });

  it("name places and DMs only while that stays short", () => {
    const nowhere = fakeAgent({
      workspaces: [place(fernhill, { allowed: true, turnedOff: true })],
    });
    expect(placesInShort(nowhere)).toBe("Nowhere now");
    const dms = [
      dmsIn(fernhill.id, [dmWith("1", "Bob", true), dmWith("2", "Cleo", true)]),
      dmsIn(marlow.id, [dmWith("3", "Dan", true)]),
    ];
    expect(openDmWords(claudeCode, dms, adaAccount.id)).toBe("Bob, Cleo and 1 more");
  });

  it("copy exactly the address or a command with it, for every app", () => {
    const address = "https://zeke.example.com/mcp";
    for (const { id } of addAgentApps) {
      expect(addAgentSteps(id, address).copied).toContain(address);
    }
    expect(addAgentSteps("codex", "https://[2001:db8::1]/mcp").copied).toBe(
      'codex mcp add zeke --url "https://[2001:db8::1]/mcp"',
    );
    expect(JSON.parse(addAgentSteps("cursor", address).copied)).toEqual({
      mcpServers: { zeke: { url: address } },
    });
    expect(addAgentSteps("claude", "http://localhost:1337/mcp").note).toContain("public address");
  });
});

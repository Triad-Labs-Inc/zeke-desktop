// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { button as buttonPrimitive } from "@ui-sdk/core/button";
import { mount } from "@ui-sdk/core/testing";
import type { StudioActivityItem, StudioChat, StudioProject, StudioScope } from "@zeke/shared";
import { studioMentionText } from "@zeke/shared/studioMentions";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioFoldedText } from "../src/renderer/components/studio/studio-folded-text.tsx";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { mentionsClipboardType } from "../src/renderer/lib/mentionChips.ts";
import {
  offeredStudioMentions,
  studioMentionChoicesOf,
} from "../src/renderer/lib/studioMentionChoices.ts";
import {
  clearStudioPlaces,
  type StudioPlaceTarget,
  studioPlaces,
  studioPlacesOf,
} from "../src/renderer/lib/studioPlaces.ts";
import { resetStudioStartedThreadsForTests } from "../src/renderer/lib/studioStartedThreads.ts";
import { resetStudioThreadOpenForTests } from "../src/renderer/lib/studioThreadOpen.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type { StudioChatPage, StudioChatSummary } from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { makeBaseTarget } from "./studioRunnerTestHelpers.ts";

/**
 * Threads, projects and the workspace by name in a conversation, as the person sees them: `@` in
 * the message box, mentions and links in messages, and what an agent read.
 */

installDialogShims();
afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  clearStudioPlaces();
  resetStudioStartedThreadsForTests();
  resetStudioThreadOpenForTests();
  window.localStorage.clear();
  Reflect.deleteProperty(document, "execCommand");
  vi.unstubAllGlobals();
});

const scope: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const uuidOf = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const yesterday = Date.now() - 24 * 60 * 60_000;
const at = (minutes: number) => new Date(yesterday + minutes * 60_000).toISOString();

const chatOf = (index: number, title: string, fields: Partial<StudioChat> = {}): StudioChat => ({
  ...topLevelStudioChatPlace,
  chatId: uuidOf(index),
  title,
  titleSource: "user",
  projectId: null,
  codebaseId: null,
  executionMode: "project_only",
  worktreePath: null,
  worktreeBranch: null,
  status: "active",
  workDir: null,
  draftText: "",
  lastTarget: makeBaseTarget(),
  createdAt: at(0),
  updatedAt: at(index),
  deletedAt: null,
  ...fields,
});
const projectOf = (index: number, name: string): StudioProject => ({
  projectId: uuidOf(index),
  name,
  instructions: "",
  tintIndex: 1,
  createdAt: at(0),
  updatedAt: at(0),
  archivedAt: null,
});
const summaryOf = (chat: StudioChat, fields: Partial<StudioChatSummary> = {}) => ({
  chat,
  activeRunStatus: null,
  pendingApprovalCount: 0,
  hasInterruptedRun: false,
  ...fields,
});

const spring = projectOf(900, "Spring launch");
const website = projectOf(901, "Website");
const plan = chatOf(1, "Launch plan", { projectId: spring.projectId });
const inside = chatOf(2, "Landing page", {
  parentChatId: plan.chatId,
  rootChatId: plan.chatId,
  projectId: spring.projectId,
});
const pricing = chatOf(3, "Pricing ideas", { projectId: spring.projectId });
const otherPricing = chatOf(4, "Pricing ideas", { projectId: website.projectId });
const settled = chatOf(5, "Old pricing", { status: "archived" });

const mention = (chat: StudioChat, title = chat.title) =>
  studioMentionText({ kind: "thread", id: chat.chatId }, title) ?? "";
const linkTo = (chat: StudioChat) => `zeke-desktop://studio/threads/${chat.chatId}`;

const runOf = (chat: StudioChat) => ({
  runId: "run-1",
  chatId: chat.chatId,
  userMessageId: "m-1",
  assistantMessageId: "m-2",
  clientRequestId: "request",
  requestHash: "hash",
  target: makeBaseTarget(),
  origin: "studio" as const,
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status: "completed" as const,
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: at(0),
  startedAt: at(0),
  finishedAt: at(1),
  suspendedAt: null,
});
const pageOf = (
  chat: StudioChat,
  said: { readonly person?: string; readonly agent?: string } = {},
  activities: ReadonlyArray<StudioActivityItem> = [],
): StudioChatPage => ({
  scope,
  chatId: chat.chatId,
  chatRevision: 1,
  chat,
  messages: (
    [
      ["m-1", "user", said.person],
      ["m-2", "assistant", said.agent],
    ] as const
  ).flatMap(([messageId, role, content], seq) =>
    content === undefined
      ? []
      : [
          {
            messageId,
            chatId: chat.chatId,
            runId: "run-1",
            role,
            content,
            attachments: [],
            seq,
            finalized: true,
            createdAt: at(0),
            updatedAt: at(0),
          },
        ],
  ),
  runs: said.person === undefined ? [] : [runOf(chat)],
  approvals: [],
  activities: { "run-1": activities },
  handoffReceipts: {},
});

/** The agent's words so far, in a task that is still at work or was stopped there. */
const brokenOff = (agent: string, status: "running" | "cancelled"): StudioChatPage => {
  const page = pageOf(plan, { person: "Go", agent });
  return { ...page, runs: page.runs.map((run) => ({ ...run, status })) };
};

const open = async (
  options: {
    readonly page?: StudioChatPage;
    readonly chats?: ReadonlyArray<StudioChatSummary>;
    readonly settled?: ReadonlyArray<StudioChat>;
    /** How many Main says are settled, when it doesn't give them all. */
    readonly settledCount?: number;
    readonly settledReady?: Promise<void>;
  } = {},
) => {
  const pages = new Map([[plan.chatId, options.page ?? pageOf(plan)]]);
  const settledChats = options.settled ?? [settled];
  const zeke = stubZeke({
    studioSnapshot: {
      ...emptyStudioSnapshot(scope),
      scopeRevision: 1,
      chats: options.chats ?? [plan, inside, pricing, otherPricing].map((chat) => summaryOf(chat)),
      projects: [spring, website],
      archivedChatCount: options.settledCount ?? settledChats.length,
      capabilities: [],
    },
    studioHandlers: {
      getStudioChatPage: (chatId) => {
        const chat = [inside, pricing, otherPricing, settled].find((one) => one.chatId === chatId);
        const data = pages.get(chatId) ?? (chat === undefined ? undefined : pageOf(chat));
        return Promise.resolve(
          data === undefined
            ? { ok: false, error: "not_found", message: "Gone" }
            : { ok: true, data },
        );
      },
      listArchivedStudioChats: async () => {
        await options.settledReady;
        return { ok: true, data: settledChats };
      },
      findStudioChat: (chatId) =>
        Promise.resolve({
          ok: true,
          data: settledChats.find((chat) => chat.chatId === chatId) ?? null,
        }),
    },
  });
  render(<StudioPage />);
  act(() => {
    studioStore.getState().actions.setScope(scope);
    studioStore.getState().actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  await act(() => studioStore.getState().actions.selectChat(plan.chatId));
  return zeke;
};
const callsOf = ({ studioCalls }: Awaited<ReturnType<typeof open>>, name: string) =>
  studioCalls.filter((call) => call.name === name);
const rename = (chat: StudioChat, title: string) =>
  act(() => {
    studioStore.setState((s) => ({
      chats: s.chats.map((each) =>
        each.chat.chatId === chat.chatId ? { ...each, chat: { ...each.chat, title } } : each,
      ),
    }));
  });

const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message Studio" });
/** UI SDK opens its list only for input it trusts, which its own helpers send. */
const type = async (text: string) => {
  const typer = mount(buttonPrimitive, {}, "<root></root>");
  box().focus();
  await act(() => typer.type(text));
  typer.unmount();
};
/** Types and presses Enter with no time between, as quick fingers do. */
const typeAndEnter = async (text: string) => {
  const typer = mount(buttonPrimitive, {}, "<root></root>");
  box().focus();
  await act(async () => {
    await typer.type(text);
    await typer.keys("Enter");
  });
  typer.unmount();
};
const press = async (...keys: Array<string>) => {
  const typer = mount(buttonPrimitive, {}, "<root></root>");
  box().focus();
  await act(() => typer.keys(...keys));
  typer.unmount();
};
const options = async () =>
  (await screen.findAllByRole("option")).map((option) => option.textContent);
const offeredTitles = () =>
  screen.queryAllByRole("option").map((option) => option.querySelector("bdi")?.textContent);
const chips = () => [...document.querySelectorAll("[data-chip]")].map((chip) => chip.textContent);
/** A draft that comes from elsewhere. */
const write = (text: string) =>
  act(() => studioStore.setState({ draftsByChat: { [plan.chatId]: text } }));
const clipboard = () => {
  const held = new Map<string, string>();
  return {
    get types() {
      return [...held.keys()];
    },
    getData: (kind: string) => held.get(kind) ?? "",
    setData: (kind: string, data: string) => void held.set(kind, data),
  };
};
/** `document.execCommand`, which jsdom has not: the text goes in the selection, the caret after it. */
const editAsBrowser = (command: string, _: boolean, inserted = ""): boolean => {
  const { value, selectionStart: start, selectionEnd: end } = box();
  const written = command === "delete" ? "" : inserted;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
    box(),
    value.slice(0, start) + written + value.slice(end),
  );
  box().setSelectionRange(start + written.length, start + written.length);
  box().dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
  return true;
};
const draft = () => studioStore.getState().draftsByChat[plan.chatId] ?? "";

describe("@ in Studio's message box", () => {
  it("offers the open thread's tree, then recent threads, then projects, and picks by keyboard", async () => {
    await open();
    await type("Use @");
    expect(await options()).toEqual([
      expect.stringContaining("Landing pageSpring launch"),
      expect.stringContaining("Pricing ideasWebsite"),
      expect.stringContaining("Pricing ideasSpring launch"),
      expect.stringContaining("Spring launchProject"),
      expect.stringContaining("WebsiteProject"),
    ]);
    await press("ArrowDown", "Enter");
    expect(box().value).toBe("Use @Pricing ideas ");
    expect(chips()).toEqual(["@Pricing ideas"]);
    expect(draft()).toBe(`Use ${mention(otherPricing)} `);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("keeps two threads of one title apart, and finds a settled one", async () => {
    await open();
    await type("@pricing");
    await waitFor(async () => expect(await options()).toHaveLength(3));
    expect((await options()).at(-1)).toContain("Old pricing");
    const user = userEvent.setup();
    await user.click(screen.getAllByRole("option")[1]!);
    await type("and @pricing");
    await waitFor(async () => expect(await options()).toHaveLength(3));
    await press("Enter");
    expect(box().value).toBe("@Pricing ideas and @Pricing ideas ");
    expect(draft()).toBe(`${mention(pricing)} and ${mention(otherPricing)} `);
  });

  it("makes no link of the same words typed by hand, and leaves each link its own thread", async () => {
    await open();
    await type("@Pricing ideas is a name. See @pricing");
    await waitFor(async () => expect(await options()).toHaveLength(3));
    const user = userEvent.setup();
    await user.click(screen.getAllByRole("option")[1]!);
    await type("and @pricing");
    await waitFor(async () => expect(await options()).toHaveLength(3));
    await press("Enter");
    const saved = `@Pricing ideas is a name. See ${mention(pricing)} and ${mention(otherPricing)} `;
    expect(draft()).toBe(saved);
    expect(chips()).toHaveLength(2);
    // Nor of one more, typed after them.
    await type("not @Pricing ideas, ok");
    expect(draft()).toBe(`${saved}not @Pricing ideas, ok`);
    expect(chips()).toHaveLength(2);
  });

  it("pastes a chip with its thread beside the same words and another thread's", async () => {
    await open();
    write(`${mention(otherPricing)} `);
    const clipboardData = clipboard();
    box().setSelectionRange(0, "@Pricing ideas".length);
    fireEvent.copy(box(), { clipboardData });
    await userEvent.setup().clear(box());
    expect(draft()).toBe("");

    await type(" and @Pricing ideas is a name. See @pricing");
    await waitFor(async () => expect(await options()).toHaveLength(3));
    await userEvent.setup().click(screen.getAllByRole("option")[1]!);
    const saved = ` and @Pricing ideas is a name. See ${mention(pricing)} `;
    expect(draft()).toBe(saved);
    box().setSelectionRange(0, 0);
    fireEvent.paste(box(), { clipboardData });
    expect(draft()).toBe(`${mention(otherPricing)}${saved}`);
    expect(chips()).toHaveLength(2);
  });

  it.each(["with the browser's own edits", "without them"])(
    "pastes and cuts the one of two links by one name that was meant, %s",
    async (way) => {
      const [first, second] = [mention(pricing), mention(otherPricing)];
      const site = studioMentionText({ kind: "project", id: website.projectId }, website.name);
      await open();
      write(`${first} ${site}`);
      if (way !== "without them") {
        Object.defineProperty(document, "execCommand", {
          configurable: true,
          value: editAsBrowser,
        });
      }
      const words = "@Pricing ideas ";
      const clipboardData = clipboard();
      clipboardData.setData("text/plain", words);
      clipboardData.setData(
        mentionsClipboardType,
        JSON.stringify({
          text: words,
          chips: [{ start: 0, end: words.length - 1, userId: `thread_${otherPricing.chatId}` }],
        }),
      );
      act(() => box().focus());
      box().setSelectionRange(0, 0);
      act(() => void fireEvent.paste(box(), { clipboardData }));
      expect(draft()).toBe(`${second} ${first} ${site}`);

      box().setSelectionRange(0, words.length);
      act(() => void fireEvent.cut(box(), { clipboardData: clipboard() }));
      expect(draft()).toBe(`${first} ${site}`);
    },
  );

  it("takes Enter only for what is typed by then", async () => {
    await open();
    await type("Ask @p");
    expect(await options()).not.toHaveLength(0);
    await typeAndEnter("ricing");
    expect(box().value).toBe("Ask @Pricing ideas ");
    expect(draft()).toBe(`Ask ${mention(otherPricing)} `);
  });

  it.each(["fix the @media queries", "@Landing page is ready", "write to me@example.com"])(
    "leaves Enter to the message when nothing is offered: %s",
    async (words) => {
      const zeke = await open({
        page: pageOf({ ...plan, draftText: "" }),
      });
      const named = words.startsWith("@Landing page");
      if (named) {
        act(() => studioStore.getState().actions.setDraft(plan.chatId, mention(inside)));
        box().setSelectionRange(box().value.length, box().value.length);
      }
      await typeAndEnter(named ? words.slice("@Landing page".length) : words);
      await waitFor(() => expect(callsOf(zeke, "startStudioRun")).toHaveLength(1));
      const sent = named ? `${mention(inside)} is ready` : words;
      expect(JSON.stringify(callsOf(zeke, "startStudioRun"))).toContain(JSON.stringify(sent));
      expect(screen.queryByRole("listbox")).toBeNull();
    },
  );

  it("never changes an open list by itself, and has the settled ones from the next key", async () => {
    const ready = Promise.withResolvers<void>();
    const zeke = await open({
      settledReady: ready.promise,
      chats: [plan, pricing].map((chat) => summaryOf(chat)),
    });
    await type("@pr");
    await waitFor(() => expect(offeredTitles()).toEqual(["Pricing ideas", "Spring launch"]));
    expect(callsOf(zeke, "listArchivedStudioChats")).toHaveLength(1);
    await press("ArrowDown");
    await act(async () => {
      ready.resolve();
      await ready.promise;
    });
    await waitFor(() => expect(studioStore.getState().settledChats).toHaveLength(1));
    expect(offeredTitles()).toEqual(["Pricing ideas", "Spring launch"]);
    expect(screen.getByRole("option", { selected: true }).textContent).toContain("Spring launch");
    // They are there as soon as something is typed, after everything active.
    await type("i");
    await waitFor(() =>
      expect(offeredTitles()).toEqual(["Pricing ideas", "Spring launch", "Old pricing"]),
    );
    // As many rows as could be before, with others in them.
    await type("c");
    await waitFor(() => expect(offeredTitles()).toEqual(["Pricing ideas", "Old pricing"]));
    expect(callsOf(zeke, "listArchivedStudioChats")).toHaveLength(1);
  });

  it("reads the settled ones once, also when there are more than Main gives", async () => {
    const many = Array.from({ length: 500 }, (_, index) =>
      chatOf(1_000 + index, `Old pricing ${index}`, { status: "archived" }),
    );
    const zeke = await open({ settled: many, settledCount: 501 });
    await type("@old");
    await waitFor(async () => expect(await options()).toHaveLength(3));
    await type(" pricing 49");
    await waitFor(async () => expect((await options())[0]).toContain("Old pricing 49"));
    // Nor when the box is left and entered again.
    await press("Escape");
    act(() => {
      box().blur();
      box().focus();
    });
    expect(callsOf(zeke, "listArchivedStudioChats")).toHaveLength(1);
    // One more is settled while the box has the focus and no list is open.
    act(() => studioStore.setState({ archivedChatCount: 502 }));
    await waitFor(() => expect(callsOf(zeke, "listArchivedStudioChats")).toHaveLength(2));
  });

  it("leaves Enter to the message when the caret is back at a mention", async () => {
    const zeke = await open();
    await type("Read @Pricing ideas");
    await options();
    await press("Enter");
    expect(draft()).toBe(`Read ${mention(otherPricing)} `);
    // As Backspace leaves it, by a typed letter, which the menu trusts here.
    box().setSelectionRange(box().value.length - 2, box().value.length);
    await type("s");
    expect(box().value).toBe("Read @Pricing ideas");
    expect(screen.queryByRole("listbox")).toBeNull();
    await press("Enter");
    await waitFor(() => expect(callsOf(zeke, "startStudioRun")).toHaveLength(1));
    expect(JSON.stringify(callsOf(zeke, "startStudioRun"))).toContain(otherPricing.chatId);
  });

  it("is a chip that goes whole, and Escape closes the list without stopping the task", async () => {
    const zeke = await open({
      chats: [summaryOf(plan, { activeRunStatus: "running" }), summaryOf(pricing)],
    });
    act(() => {
      studioStore.setState({
        activeRuns: [{ ...runOf(plan), status: "running", finishedAt: null }],
      });
    });
    await type("@pri");
    await screen.findByRole("listbox");
    await press("Escape");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(box().value).toBe("@pri");
    expect(callsOf(zeke, "stopStudioThread")).toEqual([]);
    expect(callsOf(zeke, "cancelStudioRun")).toEqual([]);

    await type("c");
    await press("Escape");
    act(() => studioStore.getState().actions.setDraft(plan.chatId, `${mention(pricing)} now`));
    expect(box().value).toBe("@Pricing ideas now");
    box().setSelectionRange(14, 14);
    const user = userEvent.setup();
    await user.keyboard("{Backspace}");
    expect(box().value).toBe("@Pricing ideas now");
    expect(document.querySelector('[data-chip="selected"]')?.textContent).toBe("@Pricing ideas");
    await user.keyboard("{Backspace}");
    expect(draft()).toBe(" now");
  });

  it("comes back with its draft by today's title, and is sent with the thread it names", async () => {
    const zeke = await open({
      page: pageOf({ ...plan, draftText: `Read ${mention(pricing, "Old name")} first` }),
      chats: [
        summaryOf({ ...plan, draftText: `Read ${mention(pricing, "Old name")} first` }),
        summaryOf(pricing),
      ],
    });
    await waitFor(() => expect(box().value).toBe("Read @Pricing ideas first"));
    expect(chips()).toEqual(["@Pricing ideas"]);
    await press("Enter");
    await waitFor(() => expect(callsOf(zeke, "startStudioRun")).toHaveLength(1));
    expect(JSON.stringify(callsOf(zeke, "startStudioRun"))).toContain(pricing.chatId);
    expect(box().value).toBe("");
  });
});

const choicesOf = (chats: ReadonlyArray<StudioChat>) =>
  studioMentionChoicesOf({
    chats: chats.map((chat) => summaryOf(chat)),
    settledChats: [],
    projects: [],
  });

describe("what @ offers", () => {
  it("matches a word's start before its middle, whatever the accents, in any script", () => {
    const choices = choicesOf([
      chatOf(10, "Campaign"),
      chatOf(11, "Übersicht für März"),
      chatOf(12, "إعادة تصميم الموقع"),
      chatOf(13, "Big paint job"),
    ]);
    const titles = (query: string) =>
      offeredStudioMentions(choices, query, null).map(({ title }) => title);
    expect(titles("pai")).toEqual(["Big paint job", "Campaign"]);
    expect(titles("ubersicht fur")).toEqual(["Übersicht für März"]);
    expect(titles("تصميم")).toEqual(["إعادة تصميم الموقع"]);
    expect(titles("nothing like it")).toEqual([]);
  });

  it("stays quick and short with thousands of threads", () => {
    const choices = choicesOf(
      Array.from({ length: 5_000 }, (_, index) => chatOf(index + 10, `Thread number ${index}`)),
    );
    const started = performance.now();
    for (const query of ["", "t", "th", "number 49", "zzz"]) {
      expect(offeredStudioMentions(choices, query, plan).length).toBeLessThanOrEqual(7);
    }
    expect(performance.now() - started).toBeLessThan(250);
  });
});

const conversation = () => screen.getByRole("main");
const link = (name: string) => screen.findByRole("link", { name });

describe("a thread named in a message", () => {
  it("shows today's title and what it is doing, and opens it", async () => {
    await open({
      page: pageOf(plan, {
        person: `Use ${mention(pricing, "Old name")}`,
        agent: `I asked [the landing thread](${linkTo(inside)}) and ${linkTo(pricing)}.`,
      }),
      chats: [
        summaryOf(plan),
        summaryOf(inside, { activeRunStatus: "running" }),
        summaryOf(pricing),
      ],
    });
    expect((await link("@Pricing ideas")).title).toBe("Spring launch");
    expect(conversation().textContent).toContain(
      "I asked Landing page (working) and Pricing ideas.",
    );
    rename(pricing, "Price list");
    expect(await link("@Price list")).toBeTruthy();
    const user = userEvent.setup();
    await user.click(await link("Landing page"));
    expect(studioStore.getState().selectedChatId).toBe(inside.chatId);
  });

  it("shows a link it breaks off in by its words, while it is written and once it is stopped", async () => {
    const whole = `I started [Landing [v2] page](${linkTo(inside)})`;
    const starts = Array.from({ length: whole.length - whole.indexOf("](") - 2 }, (_, index) =>
      whole.slice(0, whole.indexOf("](") + 2 + index),
    );
    await open({ page: brokenOff(starts[0]!, "running") });
    for (const status of ["running", "cancelled"] as const) {
      for (const start of starts) {
        const page = brokenOff(start, status);
        act(() => studioStore.setState({ chatPages: { [plan.chatId]: page } }));
        expect(conversation().textContent).toContain("I started Landing [v2] page");
        expect(conversation().textContent).not.toMatch(/\]\(|zeke-d/);
        // Only how it shows: what was saved is what the agent wrote.
        expect(studioStore.getState().chatPages[plan.chatId]?.messages[1]?.content).toBe(start);
      }
    }
    act(() =>
      studioStore.setState({ chatPages: { [plan.chatId]: brokenOff(whole, "cancelled") } }),
    );
    expect(await link("Landing page")).toBeTruthy();
    // In code it is code, as a whole one is.
    const code = `\`\`\`\n[a](${linkTo(inside).slice(0, 40)}`;
    act(() => studioStore.setState({ chatPages: { [plan.chatId]: brokenOff(code, "running") } }));
    expect(conversation().textContent).toContain(`[a](${linkTo(inside).slice(0, 40)}`);
  });

  it("shows a report cut off inside a link the same way", () => {
    const text = `Done: [Landing page](${linkTo(inside).slice(0, 40)}`;
    const { container } = render(
      <StudioFoldedText
        id="report"
        text={text}
        what="the report"
        onOpenLink={() => {}}
        resolveLocalLink={() => null}
      />,
    );
    expect(container.textContent).toBe("Done: Landing page");
  });

  it("stays plain words when it is gone or made up, and finds one that is settled", async () => {
    const madeUp = chatOf(77, "x");
    const zeke = await open({
      page: pageOf(plan, {
        person: `Not ${mention(madeUp, "Deleted one")}`,
        agent: [
          `[Gone](${linkTo(madeUp)}), [Old](${linkTo(settled)})`,
          `See [Fix [WIP] build](${linkTo(inside)}), and [Fix [WIP] that](${linkTo(madeUp)}).`,
          `[a](zeke-desktop://studio/files/${pricing.chatId})`,
          `[b](${linkTo(pricing)}?x=1)`,
          "[c](zeke-desktop://invite#code=1)",
          `\`${linkTo(pricing)}\``,
        ].join("\n\n"),
      }),
    });
    expect(await link("Old pricing")).toBeTruthy();
    expect(screen.getAllByRole("link")).toHaveLength(2);
    expect(conversation().textContent).toContain("See Landing page, and Fix [WIP] that.");
    expect(conversation().textContent).toContain("Not @Deleted one");
    expect(conversation().textContent).toContain("Gone, Old pricing (settled)");
    // It may be older than the settled ones the window reads.
    expect(callsOf(zeke, "listArchivedStudioChats")).toEqual([]);
    const user = userEvent.setup();
    await user.click(await link("Old pricing"));
    expect(studioStore.getState().selectedChatId).toBe(settled.chatId);
  });

  it("shows nothing of what the same ID was in another workspace", async () => {
    const page = pageOf(plan, { agent: `See [there](${linkTo(settled)})` });
    await open({ page });
    expect(await link("Old pricing")).toBeTruthy();
    const other = { ...scope, workspaceId: "w-other" };
    act(() => studioStore.setState({ scope: other, scopeGeneration: 99, settledChats: null }));
    expect(screen.queryByRole("link")).toBeNull();
    expect(conversation().textContent).toContain("See there");
  });
});

const step = (
  id: string,
  otherThreads: StudioActivityItem["otherThreads"],
): StudioActivityItem => ({
  id,
  kind: "tool",
  title: "Used Zeke",
  detail: null,
  status: "completed",
  startedAt: at(0),
  finishedAt: at(0),
  contentOffset: 0,
  ...(otherThreads === undefined ? {} : { otherThreads }),
});
const seen = (chat: StudioChat, title = chat.title) => ({ chatId: chat.chatId, title });

/** What the workspace has, as the window hands it to Studio. */
const productSpace = uuidOf(500);
const designSpace = uuidOf(501);
const principles = uuidOf(510);
const metrics = uuidOf(511);
const feedback = uuidOf(520);
const leads = uuidOf(521);
const withPriya = uuidOf(530);
const priya = "priyaUserId000000000000000000000P";
const channelEntry = (id: string, name: string, visibility: "public" | "private") => ({
  id,
  name,
  visibility,
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: 2,
  conversation: null,
});
const showPlaces = () => {
  const opened = vi.fn<(target: StudioPlaceTarget) => void>();
  const places = studioPlacesOf({
    viewerId: adaAccount.id,
    spaces: [
      { id: productSpace, name: "Product" },
      { id: designSpace, name: "Design" },
    ],
    docs: [
      {
        id: principles,
        title: "Product principles",
        kind: "doc",
        spaceId: designSpace,
        isOwner: true,
      },
      {
        id: metrics,
        title: "Product metrics",
        kind: "sheets",
        spaceId: productSpace,
        isOwner: true,
      },
      { id: uuidOf(512), title: "Product diary", kind: "doc", spaceId: null, isOwner: false },
    ],
    channels: [
      channelEntry(feedback, "product-feedback", "public"),
      channelEntry(leads, "leads", "private"),
      { ...channelEntry(uuidOf(522), "product-not-joined", "public"), isInChannel: false },
      {
        ...channelEntry(withPriya, "", "private"),
        conversation: {
          people: [
            { userId: adaAccount.id, name: "Ada", isYou: true, isInWorkspace: true },
            { userId: priya, name: "Priya Raman", isYou: false, isInWorkspace: true },
          ],
          isNotes: false,
          lastEntryAt: null,
        },
      },
    ],
    people: [{ userId: priya, name: "Priya Raman" }],
  });
  act(() => studioPlaces.setState({ places, open: opened }));
  return opened;
};
const placeLink = (path: string, id: string) => `zeke-desktop://studio/${path}/${id}`;

describe("the workspace in Studio's messages", () => {
  it("offers Spaces, their documents, channels and threads, each with what and where it is", async () => {
    await open({ chats: [summaryOf(plan), summaryOf(chatOf(6, "Product page copy"))] });
    showPlaces();
    await type("Read @prod");
    await waitFor(() =>
      expect(offeredTitles()).toEqual([
        "Product",
        "Product principles",
        "Product metrics",
        "product-feedback",
        "Product page copy",
      ]),
    );
    const details = screen
      .getAllByRole("option")
      .map((option) => option.querySelectorAll("bdi")[1]?.textContent);
    expect(details.slice(0, 4)).toEqual([
      "Space · 1 item",
      "Doc in Design",
      "Sheet in Product",
      "Channel",
    ]);
    expect(details[4]).toMatch(/^Thread · /);
    // The names are read out by themselves: the marks beside them are decoration.
    for (const mark of document.querySelectorAll("[role=option] > :first-child")) {
      expect(mark.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("opens from the @ button beside Attach files, and reads the settled threads", async () => {
    const zeke = await open();
    showPlaces();
    const button = screen.getByRole("button", { name: "Mention something" });
    expect(screen.getByRole("button", { name: "Attach files" }).nextElementSibling).toBe(button);
    await userEvent.click(button);
    await waitFor(() => expect(offeredTitles()).toContain("Design"));
    expect(offeredTitles()).toContain("Pricing ideas");
    expect(box().value).toBe("@");
    expect(document.activeElement).toBe(box());
    expect(callsOf(zeke, "listArchivedStudioChats")).toHaveLength(1);
    act(() => studioStore.setState({ sending: true }));
    expect(screen.getByRole("button", { name: "Mention something" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("asks again for people it could not read once the box is used, or @ is typed in it", async () => {
    await open();
    showPlaces();
    const { places } = studioPlaces.getState();
    const retryPeople = vi.fn<() => void>();
    act(() => {
      box().blur();
      studioPlaces.setState({
        places: places.filter(({ target }) => target.kind !== "person"),
        retryPeople,
      });
    });
    act(() => box().focus());
    expect(retryPeople).toHaveBeenCalledTimes(1);
    await type("Ask ");
    expect(retryPeople).toHaveBeenCalledTimes(1);
    // This time the server answers.
    retryPeople.mockImplementation(() => studioPlaces.setState({ places }));
    await type("@priya");
    await waitFor(() => expect(offeredTitles()).toContain("Priya Raman"));
  });

  it("offers a person and the direct message with them as two things", async () => {
    await open();
    showPlaces();
    await type("Ask @priya");
    await waitFor(async () => expect(await options()).toHaveLength(2));
    expect(await options()).toEqual([
      "Priya RamanPerson",
      "DM with Priya RamanLets the agent read this DM",
    ]);
    await press("Enter");
    const named = `[@Priya Raman](${placeLink("people", priya)})`;
    expect(draft()).toBe(`Ask ${named} `);
    await type("about @dm with pri");
    await waitFor(async () => expect(await options()).toHaveLength(1));
    await press("Enter");
    expect(draft()).toBe(
      `Ask ${named} about [@DM with Priya Raman](${placeLink("dms", withPriya)}) `,
    );
    expect(chips()).toEqual(["@Priya Raman", "@DM with Priya Raman"]);
  });

  it("keeps a channel's chip over the text area's own words, with # drawn on its @", async () => {
    await open();
    showPlaces();
    await type("Read @product-f");
    await waitFor(async () => expect(await options()).toHaveLength(1));
    await press("Enter");
    expect(box().value).toBe("Read @product-feedback ");
    const saved = `Read [@product-feedback](${placeLink("channels", feedback)}) `;
    expect(draft()).toBe(saved);
    const chip = document.querySelector("[data-chip]")!;
    expect(chip.getAttribute("data-chip")).toBe("other");
    const mark = chip.querySelector("[data-chip-channel-mark]")!;
    // The @ keeps its width, and the # takes none.
    expect(mark.firstElementChild?.textContent).toBe("@");
    expect(mark.firstElementChild?.className).toContain("text-transparent");
    expect(mark.lastElementChild?.textContent).toBe("#");
    expect(mark.lastElementChild?.className).toContain("absolute");

    // It goes whole, and comes back with its draft.
    const user = userEvent.setup();
    await user.keyboard("{Backspace}{Backspace}{Backspace}");
    expect(draft()).toBe("Read ");
    write(saved);
    expect(box().value).toBe("Read @product-feedback ");
    expect(chips()).toHaveLength(1);
  });

  it("copies and pastes as the same channel", async () => {
    await open();
    showPlaces();
    write(`[@product-feedback](${placeLink("channels", feedback)}) `);
    const clipboardData = clipboard();
    box().setSelectionRange(0, "@product-feedback".length);
    fireEvent.copy(box(), { clipboardData });
    await userEvent.setup().clear(box());
    fireEvent.paste(box(), { clipboardData });
    expect(draft()).toBe(`[@product-feedback](${placeLink("channels", feedback)})`);
  });

  it("opens a Space, document, channel or direct message, and only names a person", async () => {
    await open({
      page: pageOf(plan, {
        person: [
          `Read [@old-name](${placeLink("channels", feedback)})`,
          `for [@Priya](${placeLink("people", priya)})`,
          `and [@Gone](${placeLink("channels", uuidOf(599))})`,
        ].join(" "),
        agent: [
          `[Principles](${placeLink("docs", principles)})`,
          placeLink("spaces", productSpace),
          `[#product-feedback](${placeLink("channels", feedback)})`,
          `[DM](${placeLink("dms", withPriya)})`,
        ].join(", "),
      }),
    });
    const opened = showPlaces();
    expect(conversation().textContent).toContain(
      "Read #product-feedback for @Priya Raman and @Gone",
    );
    expect(screen.queryByRole("link", { name: "@Priya Raman" })).toBeNull();
    expect(screen.queryByRole("link", { name: "@Gone" })).toBeNull();
    const user = userEvent.setup();
    for (const name of ["Product principles", "Product", "DM with Priya Raman"]) {
      await user.click(await link(name));
    }
    for (const channel of screen.getAllByRole("link", { name: "#product-feedback" })) {
      await user.click(channel);
    }
    const target = { kind: "channel", id: feedback };
    expect(opened.mock.calls.map(([each]) => each)).toEqual([
      { kind: "doc", id: principles },
      { kind: "space", id: productSpace },
      { kind: "dm", id: withPriya },
      target,
      target,
    ]);
  });

  it("shows nothing of it once the window has another workspace", async () => {
    await open({ page: pageOf(plan, { agent: `See [there](${placeLink("docs", principles)})` }) });
    showPlaces();
    expect(await link("Product principles")).toBeTruthy();
    act(clearStudioPlaces);
    expect(screen.queryByRole("link")).toBeNull();
    expect(conversation().textContent).toContain("See there");
  });
});

describe("what an agent did in other threads", () => {
  it("is said in the open, linked, and without what was said there", async () => {
    const gone = chatOf(78, "Since deleted");
    await open({
      page: pageOf(plan, { person: "Go", agent: "Done." }, [
        step("a", {
          how: "looked",
          inside: "Spring launch",
          threads: [inside, pricing, otherPricing, gone].map((chat) => seen(chat)),
        }),
        step("b", { how: "read", threads: [seen(pricing, "Old name")] }),
        step("c", { how: "read", threads: [seen(gone)] }),
        step("d", { how: "read", threads: [seen(pricing)] }),
        step("e", { how: "answered", threads: [seen(inside)] }),
      ]),
    });
    await screen.findByText("Done.");
    expect(conversation().textContent).toContain("Looked through 4 threads in Spring launch");
    expect(conversation().textContent).toContain("Read Pricing ideas and Since deleted");
    expect(conversation().textContent).toContain("Answered Landing page");
    expect(screen.queryByRole("link", { name: "Since deleted" })).toBeNull();
    const user = userEvent.setup();
    const fold = screen.getByRole("button", { name: "4 threads in Spring launch" });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    await user.click(fold);
    expect(screen.getAllByRole("link", { name: "Pricing ideas" })).toHaveLength(3);
    // Two of one title are told apart by their projects.
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(
      expect.arrayContaining(["Pricing ideas (Spring launch)", "Pricing ideas (Website)"]),
    );
    await user.click(screen.getAllByRole("link", { name: "Landing page" })[0]!);
    expect(studioStore.getState().selectedChatId).toBe(inside.chatId);
  });

  it("says so when it found none, and nothing for steps of its own", async () => {
    await open({
      page: pageOf(plan, { person: "Go", agent: "Done." }, [
        step("a", { how: "looked", threads: [] }),
        step("b", undefined),
      ]),
    });
    expect(await screen.findByText("Looked for other threads and found none")).toBeTruthy();
    expect(document.querySelectorAll("[data-studio-read-threads]")).toHaveLength(1);
  });

  it("sits where it was read, also when it is told of last", async () => {
    await open({
      page: pageOf(plan, { person: "Go", agent: "First. Second." }, [
        { ...step("a", undefined), contentOffset: 14 },
        { ...step("b", { how: "read", threads: [seen(pricing)] }), contentOffset: 6 },
      ]),
    });
    await screen.findByText("First.");
    expect(conversation().textContent).toMatch(/First\..*Read Pricing ideas.*Second\./su);
  });
});

describe("Copy ID", () => {
  it("is in the page header's menu of the open thread, and in a project's menu", async () => {
    await open();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for this thread" }));
    await user.click(await screen.findByRole("menuitem", { name: "Copy ID" }));
    expect(await navigator.clipboard.readText()).toBe(plan.chatId);

    act(() => studioStore.getState().actions.openProjectHome(website.projectId));
    await user.click(await screen.findByRole("button", { name: "Actions for Website" }));
    await user.click(await screen.findByRole("menuitem", { name: "Copy ID" }));
    expect(await navigator.clipboard.readText()).toBe(website.projectId);
    expect(screen.queryByRole("button", { name: "Actions for this thread" })).toBeNull();
  });
});

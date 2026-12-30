// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { button as buttonPrimitive } from "@ui-sdk/core/button";
import { mount } from "@ui-sdk/core/testing";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ComposerMentions,
  MentionPickerContent,
  noComposerMentions,
} from "../src/renderer/components/mention-picker.tsx";
import {
  createTriggerMenuController,
  TriggerMenu,
  TriggerMenuContent,
  TriggerMenuInput,
  TriggerMenuItem,
  TriggerMenuList,
} from "../src/renderer/components/ui/trigger-menu.tsx";
import {
  mentionChoicesOf,
  mentionPeopleLimit,
  offeredMentions,
} from "../src/renderer/lib/mentionOffers.ts";
import type { MentionCandidate } from "../src/renderer/lib/mentions.ts";
import { useComposerTriggers } from "../src/renderer/lib/useComposerTriggers.ts";
import { installDialogShims } from "./fakeZeke.tsx";

/**
 * Who `@` offers in a message box, in small and large workspaces: a box
 * with the composer's own hook, menu and list. The whole composer is in
 * `mentions.test.tsx`.
 */

installDialogShims();

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

const person = (userId: string, name: string, inChannel = true): MentionCandidate => ({
  userId,
  name,
  inChannel,
});
const inSlack = (userId: string, name: string, company: string | null = null) => ({
  userId,
  name,
  inChannel: true,
  slack: true as const,
  company,
  hasPicture: false,
});
/** Member 0000, Member 0001 and so on. */
const crowd = (count: number) =>
  Array.from({ length: count }, (_, at) => person(`u-${at}`, `Member ${`${at}`.padStart(4, "0")}`));

const channelOf = (
  candidates: ReadonlyArray<MentionCandidate>,
  extra: Partial<ComposerMentions> = {},
): ComposerMentions => ({
  ...noComposerMentions,
  candidates,
  inChannel: true,
  channelName: "general",
  ...extra,
});

const onPick = vi.fn<(candidate: MentionCandidate, at: number) => void>();
afterEach(() => onPick.mockClear());

function Box({ mentions }: { mentions: ComposerMentions }) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [picker] = useState(createTriggerMenuController);
  const triggers = useComposerTriggers({ textarea, picker, mentions, onPick });
  return (
    <TriggerMenu
      controller={picker}
      triggers={triggers.triggers}
      onOpenChange={triggers.onOpenChange}
      onQueryChange={triggers.onQueryChange}
      onSelect={triggers.onSelect}
    >
      <TriggerMenuInput render={<textarea ref={textarea} aria-label="Message" />} />
      <MentionPickerContent
        mentions={mentions}
        choices={triggers.mentionChoices}
        emoji={triggers.emojiChoices}
        anchor={null}
        label={triggers.label}
        picturePlace={{ accountId: "a-1", workspaceId: "w-1" }}
      />
    </TriggerMenu>
  );
}

const show = (mentions: ComposerMentions) => {
  const shown = render(<Box mentions={mentions} />);
  return (next: ComposerMentions) => shown.rerender(<Box mentions={next} />);
};
const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });

/** Types, then presses keys, as a person would, before React draws again (see `mentions.test.tsx`). */
const type = async (text: string, ...keys: Array<string>) => {
  const typer = mount(buttonPrimitive, {}, "<root></root>");
  box().focus();
  await act(async () => {
    if (text !== "") {
      await typer.type(text);
    }
    if (keys.length > 0) {
      await typer.keys(...keys);
    }
  });
  typer.unmount();
};

const list = () => screen.findByRole("listbox");
const options = async () => within(await list()).getAllByRole("option");
const values = async () => (await options()).map((option) => option.textContent);

describe("How many people @ draws", () => {
  it.each([100, 1000])("draws at most the limit and the broadcasts of %i", async (count) => {
    show(channelOf(crowd(count)));
    await type("@");
    expect(await options()).toHaveLength(mentionPeopleLimit + 2);
    await type("member");
    // Hidden ones would count too: nothing is drawn only to be hidden.
    expect((await list()).querySelectorAll('[role="option"]')).toHaveLength(mentionPeopleLimit);
  });

  it("finds a person far past the limit once their name is typed", async () => {
    show(channelOf(crowd(5000)));
    await type("@");
    expect((await values()).join()).not.toContain("Member 4321");
    await type("4321");
    expect(await options()).toHaveLength(1);
    await type("", "Enter");
    expect(box().value).toBe("@Member 4321 ");
    expect(onPick).toHaveBeenCalledExactlyOnceWith(person("u-4321", "Member 4321"), 0);
  });

  it("says how many it lists", async () => {
    show(channelOf(crowd(1000)));
    await type("@");
    await list();
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/^52 suggestions/));
    await type("0007");
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/^1 suggestion\./));
  });
});

describe("Which people @ offers", () => {
  const some = [
    person("u-jose", "José Álvarez"),
    person("u-sam-1", "Sam Lee"),
    person("u-sam-2", "Sam Lee"),
    person("u-ann", "Mary Ann O'Neil"),
    person("u-odd", "a@b <c>"),
    person("u-out", "Samir Out", false),
  ];

  it("keeps the page's order, and matches any part of a name, whatever its case and accents", () => {
    const offered = (typed: string) =>
      offeredMentions(mentionChoicesOf(some, true), typed).items.map((item) => item.value);
    expect(offered("")).toEqual([...some.map((each) => each.userId), "channel", "here"]);
    expect(offered("sam")).toEqual(["u-sam-1", "u-sam-2", "u-out"]);
    expect(offered("JOSE al")).toEqual(["u-jose"]);
    expect(offered("josé")).toEqual(["u-jose"]);
    expect(offered("mary ann ")).toEqual(["u-ann"]);
    expect(offered("lee")).toEqual(["u-sam-1", "u-sam-2"]);
    expect(offered("he")).toEqual(["here"]);
    expect(offered("zz")).toEqual([]);
  });

  it("keeps the menu open over the spaces of a name", async () => {
    show(channelOf(some));
    await type("@mary ann o");
    expect(await options()).toHaveLength(1);
  });

  it("picks the second of two people of one name, where the @ is", async () => {
    show(channelOf(some));
    await type("Hi @sam");
    await type("", "ArrowDown", "Enter");
    expect(onPick).toHaveBeenCalledExactlyOnceWith(some[2], 3);
    expect(box().value).toBe("Hi @Sam Lee ");
  });

  it("takes Enter for what was just typed, before the list is drawn again", async () => {
    show(channelOf([...crowd(200), person("u-zoe", "Zoe Last")]));
    await type("@");
    await list();
    await type("zoe", "Enter");
    expect(onPick).toHaveBeenCalledExactlyOnceWith(person("u-zoe", "Zoe Last"), 0);
    // And with the menu not drawn at all yet.
    await type("@member 0150", "Enter");
    expect(box().value).toBe("@Zoe Last @Member 0150 ");
  });

  it("stays closed when nothing matches, and opens again once something does", async () => {
    show(channelOf(some));
    await type("@zz");
    expect(screen.queryByRole("listbox")).toBeNull();
    box().setSelectionRange(1, 3);
    await type("sa");
    expect(await options()).toHaveLength(3);
  });
});

describe("@channel and @here", () => {
  it("come after the people and a line, and are reached with one press up", async () => {
    show(channelOf(crowd(3000)));
    await type("@");
    expect((await values()).slice(-2)).toEqual([
      "@channelEveryone in # general",
      "@hereEveryone online in # general",
    ]);
    const line = (await list()).querySelector('[data-slot="trigger-menu-separator"]');
    // The people, then the words that say there are more, then the line.
    expect(line?.previousElementSibling?.previousElementSibling?.textContent).toContain(
      "Member 0049",
    );
    expect(line?.nextElementSibling?.textContent).toContain("@channel");
    expect(line?.hasAttribute("hidden")).toBe(false);
    await type("", "ArrowUp", "Enter");
    expect(box().value).toBe("@here ");
    expect(onPick).not.toHaveBeenCalled();
  });

  it("are found by typing them, also when more people than the limit match", async () => {
    const chans = Array.from({ length: 300 }, (_, at) => person(`u-${at}`, `Chan ${at}`));
    show(channelOf(chans));
    await type("@chan");
    expect(await options()).toHaveLength(mentionPeopleLimit + 1);
    expect((await list()).querySelector('[data-slot="trigger-menu-separator"]')).toBeNull();
    await type("nel", "Enter");
    expect(box().value).toBe("@channel ");
  });

  it("are not offered in a conversation", async () => {
    show(channelOf(crowd(3), { inChannel: false }));
    await type("@");
    expect(await options()).toHaveLength(3);
    await type("here");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });
});

const named = (name: string) => channelOf([person("u-ann", name)]);

describe("People who arrive while someone types", () => {
  const found = inSlack("s-zoe", "Zoé Partner", "Example Partner");

  it("searches Slack once typing pauses and opens again with who was found", async () => {
    const search = vi.fn<(query: string) => Promise<void>>(() => Promise.resolve());
    const extra = { onSearchSlackPeople: search };
    const update = show(channelOf(crowd(200), extra));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const typing = { done: false };
    const typed = type("@zoe").finally(() => {
      typing.done = true;
    });
    while (!typing.done) {
      await vi.advanceTimersByTimeAsync(0);
    }
    await typed;
    expect(screen.queryByRole("listbox")).toBeNull();
    act(() => void vi.advanceTimersByTime(149));
    expect(search).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1));
    expect(search).toHaveBeenCalledExactlyOnceWith("zoe");
    vi.useRealTimers();
    await act(async () => update(channelOf([...crowd(200), found], extra)));
    expect(await values()).toEqual(["ZZoé PartnerExample Partner· Slack"]);
    await type("", "Enter");
    expect(onPick).toHaveBeenCalledExactlyOnceWith(found, 0);
    expect(box().value).toBe("@Zoé Partner ");
  });

  it("adds them to an open list, in their place, and picks them", async () => {
    const before = [person("u-ann", "Ann"), person("u-dan", "Dan Annis")];
    const bo = inSlack("s-bo", "Bo Ann");
    const update = show(channelOf(before, { inChannel: false }));
    await type("@ann");
    expect(await values()).toEqual(["AAnn", "DDan Annis"]);
    await act(async () => update(channelOf([before[0]!, bo, before[1]!], { inChannel: false })));
    expect(await values()).toEqual(["AAnn", "BBo AnnSlack", "DDan Annis"]);
    await type("", "ArrowDown", "Enter");
    expect(onPick).toHaveBeenCalledExactlyOnceWith(bo, 0);
  });

  it("shows a Slack person's picture and company", async () => {
    show(channelOf([{ ...found, hasPicture: true }]));
    await type("@zo");
    const [option] = await options();
    expect(option?.textContent).toContain("Example Partner· Slack");
    expect(option?.querySelector("img")?.getAttribute("src")).toContain("s-zoe");
  });

  it("keeps the arrow keys' place on its person", async () => {
    const before = [person("u-ann", "Ann"), person("u-dan", "Dan Annis")];
    const update = show(channelOf(before));
    await type("@ann");
    await type("", "ArrowDown");
    await act(async () => update(channelOf([inSlack("s-al", "Al Ann"), ...before])));
    expect((await values())[0]).toContain("Al Ann");
    await type("", "Enter");
    expect(onPick).toHaveBeenCalledExactlyOnceWith(before[1], 0);
  });

  it("asks for the people when there is no one to offer yet, and offers them once here", async () => {
    const onPickerOpen = vi.fn<() => void>();
    const update = show(channelOf([], { inChannel: false, onPickerOpen }));
    await type("@");
    expect(onPickerOpen).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    await act(async () => update(channelOf(crowd(3), { inChannel: false, onPickerOpen })));
    await type("m");
    expect(await options()).toHaveLength(3);
  });

  // As often as the picker did when it drew everyone: it opened for a moment
  // at each letter nobody matched, and asked each time.
  it("asks for the people on opening, then at each letter while closed with no match", async () => {
    const onPickerOpen = vi.fn<() => void>();
    show(channelOf(crowd(3), { onPickerOpen }));
    const asked: Array<number> = [];
    for (const key of ["@", "z", "q", "x", " ", "@", "m"]) {
      onPickerOpen.mockClear();
      await type(key);
      asked.push(onPickerOpen.mock.calls.length);
    }
    expect(asked).toEqual([1, 0, 1, 1, 1, 1, 0]);
  });

  it("asks once for a later @ while there is still no one to offer", async () => {
    const onPickerOpen = vi.fn<() => void>();
    show(channelOf([], { inChannel: false, onPickerOpen }));
    await type("@");
    await type("z");
    await type(" ");
    onPickerOpen.mockClear();
    await type("@");
    expect(onPickerOpen).toHaveBeenCalledOnce();
  });

  it("asks once for a name that comes with its @ in one go, as a paste does", async () => {
    const onPickerOpen = vi.fn<() => void>();
    show(channelOf([], { inChannel: false, onPickerOpen }));
    // The menu first hears of the text at the last letter.
    box().value = "@an";
    box().setSelectionRange(3, 3);
    await type("n");
    expect(onPickerOpen).toHaveBeenCalledOnce();
  });

  it("writes a person's new name, changed while the list was closed or open", async () => {
    const update = show(named("Ann Old"));
    await type("@ann", "Enter");
    await act(async () => update(named("Ann New")));
    await type("@ann");
    expect((await values())[0]).toContain("Ann New");
    await act(async () => update(named("Ann Newer")));
    await type("", "Enter");
    expect(box().value).toBe("@Ann Old @Ann Newer ");
    await type("@ann", "Enter");
    expect(box().value).toBe("@Ann Old @Ann Newer @Ann Newer ");
  });

  it("shows presence as it changes, in an open list", async () => {
    const people = crowd(1);
    const update = show(channelOf(people, { presenceOf: () => "away" }));
    await type("@");
    expect((await values())[0]).not.toContain("online");
    await act(async () => update(channelOf(people, { presenceOf: () => "online" })));
    expect((await values())[0]).toContain("online");
  });
});

/** P 000, P 001 and so on, from `from`. */
const numbered = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, at) => {
    const number = `${from + at}`.padStart(3, "0");
    return person(`u-${number}`, `P ${number}`);
  });
const downs = (count: number) => Array.from({ length: count }, () => "ArrowDown");
const highlightedRow = async () =>
  (await list()).querySelector("[data-highlighted]")?.getAttribute("data-mention-id");

describe.each(["@", "@p"])("The arrow keys' place after %s, when people arrive", (typed) => {
  it("stays on a person whom others push past the limit", async () => {
    const all = numbered(0, 120);
    const update = show(channelOf(all));
    await type(typed);
    await type("", "ArrowDown", "ArrowDown");
    await act(async () => update(channelOf([...all.slice(60), ...all.slice(0, 60)])));
    expect(await highlightedRow()).toBe("u-002");
    expect(await options()).toHaveLength(mentionPeopleLimit + 1 + (typed === "@" ? 2 : 0));
    await type("", "Enter");
    expect(onPick).toHaveBeenCalledExactlyOnceWith(all[2], 0);
  });

  it("stays on the last person when one who sorts first arrives, and the list stays short", async () => {
    let people = numbered(0, 80);
    const update = show(channelOf(people, { inChannel: false }));
    await type(typed);
    await type("", "ArrowUp");
    for (let wave = 0; wave < 4; wave += 1) {
      people = [person(`u-new-${wave}`, `P new ${wave}`), ...people];
      await act(async () => update(channelOf(people, { inChannel: false })));
      expect(await options()).toHaveLength(mentionPeopleLimit + 1);
    }
    expect(await highlightedRow()).toBe("u-049");
    await type("", "Enter");
    expect(onPick).toHaveBeenCalledExactlyOnceWith(person("u-049", "P 049"), 0);
  });

  it("goes to the first row when its person is gone", async () => {
    const all = numbered(0, 120);
    const update = show(channelOf(all));
    await type(typed);
    await type("", "ArrowDown", "ArrowDown");
    await act(async () => update(channelOf([...all.slice(60), ...all.slice(0, 60)])));
    await act(async () => update(channelOf([...all.slice(60), ...all.slice(3, 60)])));
    expect(await highlightedRow()).toBe("u-060");
    expect((await values()).join()).not.toContain("P 002");
    await type("", "Enter");
    expect(onPick).toHaveBeenCalledExactlyOnceWith(all[60], 0);
  });

  it("is forgotten when the list closes or the text changes", async () => {
    const all = numbered(0, 120);
    const update = show(channelOf(all, { inChannel: false }));
    await type(typed);
    await type("", "ArrowDown", "ArrowDown");
    await act(async () =>
      update(channelOf([...all.slice(60), ...all.slice(0, 60)], { inChannel: false })),
    );
    expect(await options()).toHaveLength(mentionPeopleLimit + 1);
    await type("", "Escape");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    await type(` ${typed}`);
    expect(await options()).toHaveLength(mentionPeopleLimit);
    await type(typed === "@" ? "p" : " ");
    expect(await options()).toHaveLength(mentionPeopleLimit);
  });
});

/** The picker as it was before the limit: everyone drawn, and the menu's own matching. */
function UncappedBox({ mentions }: { mentions: ComposerMentions }) {
  return (
    <TriggerMenu triggers={[{ char: "@", spaces: 3, maxLength: 64 }]}>
      <TriggerMenuInput render={<textarea aria-label="Message" />} />
      <TriggerMenuContent>
        <TriggerMenuList>
          {mentions.candidates.map((candidate) => (
            <TriggerMenuItem
              key={candidate.userId}
              value={candidate.userId}
              label={candidate.name}
              onSelect={(_, details) => onPick(candidate, details.match.start)}
            >
              {candidate.name}
            </TriggerMenuItem>
          ))}
        </TriggerMenuList>
      </TriggerMenuContent>
    </TriggerMenu>
  );
}

describe("Who Enter picks", () => {
  it.each(Array.from({ length: 8 }, (_, seed) => seed + 1))(
    "is who the uncapped picker picked, whoever comes and goes (seed %i)",
    async (seed) => {
      let state = seed;
      const random = (below: number) => {
        state = (state * 48_271) % 2_147_483_647;
        return state % below;
      };
      const everyone = numbered(0, 80);
      const views = [everyone.filter(() => random(4) > 0)];
      for (let wave = 1 + random(3); wave > 0; wave -= 1) {
        // Some come, some leave, and a group of them goes first.
        const some = everyone.filter(() => random(8) > 0);
        const cut = random(some.length);
        views.push([...some.slice(cut), ...some.slice(0, cut)]);
      }
      const text = ["@", "@p", "@p 0", "@1"][random(4)] ?? "@";
      // Within the limit: past it the two lists differ on purpose.
      const steps = downs(random(8));
      const more = random(3) === 0 ? "0" : "";
      const at = (view: number) => channelOf(views[view] ?? [], { inChannel: false });
      const pickedIn = async (Shown: typeof Box) => {
        onPick.mockClear();
        const shown = render(<Shown mentions={at(0)} />);
        await type(text);
        await type("", ...steps);
        for (let view = 1; view < views.length; view += 1) {
          await act(async () => shown.rerender(<Shown mentions={at(view)} />));
        }
        await type(more, "Enter");
        const picked = onPick.mock.calls.map(([candidate]) => candidate.userId);
        cleanup();
        return picked;
      };
      const before = await pickedIn(UncappedBox);
      expect(before).toHaveLength(1);
      expect(await pickedIn(Box)).toEqual(before);
    },
  );
});

describe("The line that says to keep typing", () => {
  const words = "Keep typing to find others";
  /** The line in the list, not what a screen reader is told beside it. */
  const line = async () => within(await list()).queryByText(words);
  const inDm = { inChannel: false };

  it.each(["@", "@p"])("shows after %s for 51 people, not for 50", async (typed) => {
    const update = show(channelOf(numbered(0, 50)));
    await type(typed);
    expect(await options()).toHaveLength(mentionPeopleLimit + (typed === "@" ? 2 : 0));
    expect(await line()).toBeNull();
    // One more arrives while the list is open, then leaves.
    await act(async () => update(channelOf(numbered(0, 51))));
    expect((await line())?.previousElementSibling?.textContent).toContain("P 049");
    await act(async () => update(channelOf(numbered(0, 50))));
    expect(await line()).toBeNull();
  });

  it("comes before the separator, or straight before @channel where there is none", async () => {
    const chans = Array.from({ length: 51 }, (_, at) => person(`u-${at}`, `Chan ${at}`));
    show(channelOf(chans));
    await type("@");
    const separator = (await line())?.nextElementSibling;
    expect(separator?.getAttribute("data-slot")).toBe("trigger-menu-separator");
    expect(separator?.nextElementSibling?.textContent).toContain("@channel");
    await type("chan");
    expect((await line())?.nextElementSibling?.textContent).toContain("@channel");
  });

  it("goes once everyone who matches is offered", async () => {
    show(channelOf(numbered(0, 120)));
    await type("@p");
    expect(await line()).not.toBeNull();
    await type(" 11");
    expect(await options()).toHaveLength(10);
    expect(await line()).toBeNull();
  });

  it("is passed over by the arrow keys and Enter, and a press on it picks nobody", async () => {
    show(channelOf(numbered(0, 60)));
    await type("@");
    fireEvent.click((await line())!);
    expect(onPick).not.toHaveBeenCalled();
    expect(box().value).toBe("@");
    // From the first person down past the 50th to @channel, and back.
    await type("", ...downs(50));
    expect((await list()).querySelector("[data-highlighted]")?.textContent).toContain("@channel");
    await type("", "ArrowUp", "Enter");
    expect(onPick).toHaveBeenCalledExactlyOnceWith(person("u-049", "P 049"), 0);
  });

  it.each(["@", "@p"])("counts the person kept past the limit after %s", async (typed) => {
    const all = numbered(0, 52);
    const update = show(channelOf(all.slice(0, 50), inDm));
    await type(typed);
    await type("", "ArrowUp");
    // 51 match, and all of them are offered.
    await act(async () => update(channelOf([all[50]!, ...all.slice(0, 50)], inDm)));
    expect(await options()).toHaveLength(51);
    expect(await line()).toBeNull();
    // 52 match: one is not.
    await act(async () => update(channelOf([all[51]!, all[50]!, ...all.slice(0, 50)], inDm)));
    expect(await options()).toHaveLength(51);
    expect((await line())?.previousElementSibling?.textContent).toContain("P 049");
    // The kept person may also come before the one that is not offered.
    await act(async () => update(channelOf([...all.slice(1, 51), all[49]!, all[0]!], inDm)));
    expect(await line()).not.toBeNull();
  });

  it("is no option, and is said beside the list once typing pauses", async () => {
    show(channelOf(crowd(60)));
    await type("@");
    const shown = await line();
    expect(shown?.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(shown?.closest('[role="option"]')).toBeNull();
    await waitFor(() => expect(screen.getAllByText(words)).toHaveLength(2));
    const said = screen.getAllByText(words).find((each) => each !== shown);
    expect(said?.getAttribute("aria-live")).toBe("polite");
    expect(said?.closest('[role="listbox"]')).toBeNull();
    // The count stays that of what can be chosen.
    expect(screen.getByRole("status").textContent).toMatch(/^52 suggestions/);
    await type("0007");
    expect(screen.queryByText(words)).toBeNull();
  });

  it("searches the people once per text, and stops at the first who is not offered", () => {
    let read = 0;
    const people = crowd(1000).map(({ userId: value, name }) => ({
      value,
      get label() {
        read += 1;
        return name;
      },
    }));
    const choices = { ...mentionChoicesOf([], true), people };
    expect(offeredMentions(choices, "member").hasMore).toBe(true);
    expect(offeredMentions(choices, "member").items).toHaveLength(mentionPeopleLimit);
    expect(read).toBe(mentionPeopleLimit + 1);
  });
});

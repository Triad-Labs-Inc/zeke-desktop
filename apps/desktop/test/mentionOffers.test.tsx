// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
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
  TriggerMenuInput,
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

afterEach(cleanup);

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
      offeredMentions(mentionChoicesOf(some, true), typed).map((item) => item.value);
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
    expect(line?.previousElementSibling?.textContent).toContain("Member 0049");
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
    await type("@zoe");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(search).not.toHaveBeenCalled();
    await waitFor(() => expect(search).toHaveBeenCalledExactlyOnceWith("zoe"));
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

  it("asks for the people when nobody matches the first letters", async () => {
    const onPickerOpen = vi.fn<() => void>();
    show(channelOf(crowd(3), { onPickerOpen }));
    await type("@zo");
    expect(onPickerOpen).toHaveBeenCalled();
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

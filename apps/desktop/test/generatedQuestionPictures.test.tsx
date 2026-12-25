// @vitest-environment jsdom
import { act, cleanup, configure, fireEvent, render, screen } from "@testing-library/react";
import { checkGeneratedUi, saveGeneratedUi } from "@zeke/shared/generatedUi";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GeneratedQuestion } from "../src/renderer/lib/generatedUi/generated-question.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";
import type { TempLibrary, TempLibraryModule } from "./studioTempLibraryTypes.ts";

// A compared picture from the file on disk to the card: main's own handler
// and reader answer the window, over a real library in temporary folders.

installDialogShims();
configure({ asyncUtilTimeout: 10_000 });

// jsdom's window has a `Uint8Array` of its own, which main's file reading
// takes for text. A real window and main each have one, and so does this.
Reflect.set(globalThis, "Uint8Array", structuredClone(new Uint8Array(0)).constructor);

const scopeA = { accountId: "acct-a", workspaceId: "00000000-0000-4000-8000-000000000001" };
const scopeB = { accountId: "acct-a", workspaceId: "00000000-0000-4000-8000-000000000002" };

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
const redPng = bytesOf(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
);
const bluePng = bytesOf(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
);
const gif = bytesOf("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7");
const svg = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><script>alert(1)</script></svg>',
);

let library: TempLibrary;
/** Every object address there is now. jsdom has none of its own. */
const addresses = new Map<string, Blob>();
let made = 0;

beforeAll(async () => {
  // Not typed by its path: this file is checked without Node's types.
  const { openTempLibrary } = await vi.importActual<TempLibraryModule>("./studioTempLibrary.ts");
  library = await openTempLibrary();
  // The first to need main loads all of it, beside every other test's own loading.
}, 30_000);
afterAll(() => library.close());

let read = vi.fn<TempLibrary["read"]>();

beforeEach(async () => {
  await library.openWorkspace("a");
  read = vi.fn<TempLibrary["read"]>((request) => library.read(request));
  stubZeke({ studioHandlers: { readStudioLibraryFilePreview: read } });
  act(() => studioStore.setState({ scope: scopeA }));
  made = 0;
  URL.createObjectURL = (blob) => {
    made += 1;
    const address = `blob:card/${made}`;
    if (blob instanceof Blob) addresses.set(address, blob);
    return address;
  };
  URL.revokeObjectURL = (address) => void addresses.delete(address);
});

afterEach(() => {
  cleanup();
  const kept = addresses.size;
  addresses.clear();
  act(() => studioStore.getState().actions.resetForTests());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (kept > 0) throw new Error(`${kept} picture addresses outlived their card.`);
});

const card = (pictures: ReadonlyArray<{ fileId: string; versionNumber: number; alt?: string }>) => {
  const check = checkGeneratedUi({
    root: "q",
    elements: {
      q: {
        type: "Compare",
        props: {
          id: "q",
          label: "Which one?",
          options: [
            ...pictures.map((picture, index) => ({
              label: `Picture ${index + 1}`,
              preview: { kind: "image", ...picture },
            })),
            { label: "Words", preview: { kind: "text", text: "Hello" } },
          ],
        },
      },
    },
  });
  if (!check.ok) throw new Error(check.errors.join("\n"));
  // Read back from JSON each time, as a store that streams would hand it over.
  const saved: unknown = JSON.parse(JSON.stringify(saveGeneratedUi(check.spec)));
  return (
    <GeneratedQuestion
      questionKey="one"
      saved={saved}
      onSend={() => undefined}
      onSkip={() => undefined}
    />
  );
};

/** What the browser would draw for the picture: its bytes and their type. */
const shownBytes = async (alt: string) => {
  const blob = addresses.get((await screen.findByAltText<HTMLImageElement>(alt)).src);
  if (blob === undefined) throw new Error("The picture has no bytes behind its address.");
  return { type: blob.type, bytes: new Uint8Array(await blob.arrayBuffer()) };
};

const switchTo = (scope: typeof scopeA) =>
  act(() =>
    studioStore.setState(({ scopeGeneration }) => ({
      scope,
      scopeGeneration: scopeGeneration + 1,
    })),
  );

describe("a compared picture", () => {
  it("shows the bytes of exactly the version asked for", async () => {
    const fileId = await library.add("layout.png", redPng);
    await library.addSecondVersion(fileId, bluePng);
    render(
      card([
        { fileId, versionNumber: 1, alt: "The first" },
        { fileId, versionNumber: 2, alt: "The second" },
      ]),
    );
    expect(await shownBytes("The first")).toEqual({ type: "image/png", bytes: redPng });
    expect(await shownBytes("The second")).toEqual({ type: "image/png", bytes: bluePng });
    expect(screen.getByRole("radio", { name: "Picture 1" }).querySelector("img")?.src).toBe(
      screen.getByAltText<HTMLImageElement>("The first").src,
    );
  });

  it("says it is on its way first, and goes by the bytes, not the name", async () => {
    const fileId = await library.add("really-a-gif.png", gif);
    render(card([{ fileId, versionNumber: 1, alt: "Moving" }]));
    await screen.findByText("Loading image…");
    expect(await shownBytes("Moving")).toEqual({ type: "image/gif", bytes: gif });
    expect(screen.queryByText("Loading image…")).toBeNull();
  });

  it.each<[string, string, () => Promise<{ fileId: string; versionNumber: number }>]>([
    [
      "a file that is not there",
      "not_found",
      async () => ({ fileId: "no-such-file", versionNumber: 1 }),
    ],
    [
      "a version that is not there, rather than the latest",
      "not_found",
      async () => ({ fileId: await library.add("a.png", redPng), versionNumber: 2 }),
    ],
    [
      "a file gone from the disk",
      "not_found",
      async () => {
        const fileId = await library.add("a.png", redPng);
        await library.loseVersions(fileId);
        return { fileId, versionNumber: 1 };
      },
    ],
    [
      "a file of another workspace",
      "not_found",
      async () => {
        const fileId = await library.add("a.png", redPng);
        await library.openWorkspace("b");
        act(() => studioStore.setState({ scope: scopeB }));
        return { fileId, versionNumber: 1 };
      },
    ],
    ["an SVG", "read", async () => ({ fileId: await library.add("a.svg", svg), versionNumber: 1 })],
    [
      "an SVG called a PNG",
      "read",
      async () => ({ fileId: await library.add("a.png", svg), versionNumber: 1 }),
    ],
    [
      "a picture over the reader's limit",
      "invalid_state",
      async () => {
        const large = new Uint8Array(16 * 1024 * 1024 + 1);
        large.set(redPng);
        return { fileId: await library.add("large.png", large), versionNumber: 1 };
      },
    ],
    [
      "a PNG cut off after its first bytes",
      "read",
      async () => ({
        fileId: await library.add("a.png", redPng.subarray(0, 12)),
        versionNumber: 1,
      }),
    ],
  ])("says so instead of %s (main: %s)", async (_name, answered, picture) => {
    render(card([{ ...(await picture()), alt: "Nothing" }]));
    expect(await screen.findByText("Image not available")).toBeTruthy();
    expect(read).toHaveBeenCalledOnce();
    // For the reason meant: main refuses it, or hands it over and the window does.
    const [request] = read.mock.calls[0] ?? [];
    const answer = request === undefined ? undefined : await library.read(request);
    expect(answer?.ok === true ? "read" : answer?.error).toBe(answered);
    expect(screen.queryByAltText("Nothing")).toBeNull();
    expect(made).toBe(0);
  });

  it("says so when the browser cannot draw the bytes after all", async () => {
    const fileId = await library.add("a.png", redPng);
    render(card([{ fileId, versionNumber: 1, alt: "Odd" }]));
    fireEvent.error(await screen.findByAltText("Odd"));
    expect(screen.getByText("Image not available")).toBeTruthy();
  });

  it("is read once, for two tiles and however often the card is drawn", async () => {
    const fileId = await library.add("a.png", redPng);
    const pictures = [
      { fileId, versionNumber: 1, alt: "Here" },
      { fileId, versionNumber: 1, alt: "There" },
    ];
    const { rerender } = render(card(pictures));
    rerender(card(pictures));
    const { src } = await screen.findByAltText<HTMLImageElement>("Here");
    for (let word = 0; word < 20; word += 1) {
      rerender(card(pictures));
    }
    expect(screen.getByAltText<HTMLImageElement>("Here").src).toBe(src);
    expect(screen.getByAltText<HTMLImageElement>("There").src).toBe(src);
    expect(read).toHaveBeenCalledOnce();
    expect(made).toBe(1);
  });

  it("lets go of its address with the card", async () => {
    const fileId = await library.add("a.png", redPng);
    const { unmount } = render(card([{ fileId, versionNumber: 1, alt: "Here" }]));
    await screen.findByAltText("Here");
    expect(addresses.size).toBe(1);
    unmount();
    expect(addresses.size).toBe(0);
  });

  it("makes no address for a card that is gone before the picture arrives", async () => {
    const fileId = await library.add("a.png", redPng);
    const { unmount } = render(card([{ fileId, versionNumber: 1, alt: "Here" }]));
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    unmount();
    await vi.waitFor(() => expect(read).toHaveResolved());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(made).toBe(0);
  });

  it("is refused by the store itself once the workspace changed", async () => {
    const fileId = await library.add("a.png", redPng);
    const { readLibraryPicture } = studioStore.getState().actions;
    await expect(readLibraryPicture(fileId, 1, scopeB)).rejects.toThrow("could not be read");
    expect(read).not.toHaveBeenCalled();
    const reading = readLibraryPicture(fileId, 1, scopeA);
    switchTo(scopeB);
    await expect(reading).rejects.toThrow("could not be read");
  });

  it("goes when the workspace changes, and is not read for the new one", async () => {
    const fileId = await library.add("a.png", redPng);
    render(card([{ fileId, versionNumber: 1, alt: "Here" }]));
    await screen.findByAltText("Here");
    switchTo(scopeB);
    expect(screen.queryByAltText("Here")).toBeNull();
    expect(screen.getByText("Image not available")).toBeTruthy();
    expect(addresses.size).toBe(0);
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0]?.[0].expectedScope).toEqual(scopeA);
  });

  it("shows nothing that arrives after the workspace changed, there or back", async () => {
    const fileId = await library.add("a.png", redPng);
    const held = Promise.withResolvers<void>();
    read.mockImplementationOnce(async (request) => {
      const answer = await library.read(request);
      await held.promise;
      return answer;
    });
    render(card([{ fileId, versionNumber: 1, alt: "Here" }]));
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    switchTo(scopeB);
    held.resolve();
    await act(() => held.promise);
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(made).toBe(0);
    // Back in its own workspace, it is read again.
    switchTo(scopeA);
    expect(await shownBytes("Here")).toEqual({ type: "image/png", bytes: redPng });
    expect(read).toHaveBeenCalledTimes(2);
  });
});

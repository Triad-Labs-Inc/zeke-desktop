// @vitest-environment jsdom
import { act, cleanup, configure, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { GeneratedUiAnswers } from "@zeke/shared/generatedUi";
import { afterEach, expect, it, vi } from "vitest";
import { GeneratedQuestion } from "../src/renderer/lib/generatedUi/generated-question.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";
import type { AskingThread, AskingThreadModule } from "./studioAskingThreadTypes.ts";

// "I made two layouts, which do you prefer?", from the agent's files to its next prompt.

installDialogShims();
configure({ asyncUtilTimeout: 10_000 });
// As in generatedQuestionPictures.test.tsx: main and jsdom's window must share one `Uint8Array`.
Reflect.set(globalThis, "Uint8Array", structuredClone(new Uint8Array(0)).constructor);

const scope = { accountId: "acct-a", workspaceId: "00000000-0000-4000-8000-000000000001" };
const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
const redPng = bytesOf(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
);
const bluePng = bytesOf(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
);

const option = (label: string, file: string) => ({
  label,
  preview: { kind: "image", file, alt: `${label} layout` },
});

let thread: AskingThread | undefined;

afterEach(async () => {
  cleanup();
  act(() => studioStore.getState().actions.resetForTests());
  vi.unstubAllGlobals();
  await thread?.close();
});

it("shows two pictures a run just made by their names, and gives the agent the one picked", async () => {
  const { openAskingThread } = await vi.importActual<AskingThreadModule>("./studioAskingThread.ts");
  thread = await openAskingThread();
  const { ask, read, answer, nextPrompt } = thread;
  stubZeke({ studioHandlers: { readStudioLibraryFilePreview: read } });
  act(() => studioStore.setState({ scope }));
  const addresses = new Map<string, Blob>();
  URL.createObjectURL = (blob) => {
    const address = `blob:card/${addresses.size}`;
    if (blob instanceof Blob) addresses.set(address, blob);
    return address;
  };
  URL.revokeObjectURL = () => undefined;

  const { questionId, saved } = await ask(
    { "layout-a.png": redPng, "layout-b.png": bluePng },
    {
      root: "look",
      elements: {
        look: {
          type: "Compare",
          props: {
            id: "look",
            label: "Which do you prefer?",
            options: [option("Airy", "layout-a.png"), option("Dense", "layout-b.png")],
          },
        },
      },
    },
  );
  expect(JSON.stringify(saved)).not.toContain("layout-a.png");

  const answers = Promise.withResolvers<GeneratedUiAnswers>();
  render(
    <GeneratedQuestion
      questionKey={questionId}
      saved={saved}
      onSend={(given) => answers.resolve(given)}
      onSkip={() => undefined}
    />,
  );
  for (const [alt, bytes] of [
    ["Airy layout", redPng],
    ["Dense layout", bluePng],
  ] as const) {
    const { src } = await screen.findByAltText<HTMLImageElement>(alt);
    expect(new Uint8Array(await addresses.get(src)!.arrayBuffer())).toEqual(bytes);
  }
  const user = userEvent.setup();
  await user.click(screen.getByRole("radio", { name: "Dense" }));
  await user.click(screen.getByRole("button", { name: "Use this one" }));
  expect(await answer(questionId, await answers.promise)).toBe(true);
  expect(await nextPrompt()).toContain('{"look":"Dense"}');
}, 30_000);

// @vitest-environment jsdom
import { act, cleanup, configure, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { resetQuestionAnsweringForTests } from "../src/renderer/lib/studioQuestionAnswers.ts";
import { resetStudioQuestionFocusForTests } from "../src/renderer/lib/studioQuestionFocus.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";
import type { StudioMainForTests, StudioMainForTestsModule } from "./studioQuestionMainTypes.ts";

/** The whole way: an agent's tool call, Main, its patches, the card, a click, and Main again. */

// Nobody here presses twice, so no press has to wait for its card.
vi.mock("../src/renderer/lib/pressInPlace.ts", () => ({ usePressInPlace: () => undefined }));

installDialogShims();
configure({ asyncUtilTimeout: 10_000 });

const { openStudioMain } =
  await vi.importActual<StudioMainForTestsModule>("./studioQuestionMain.ts");

let main: StudioMainForTests;
beforeEach(async () => {
  main = await openStudioMain();
});

afterEach(async () => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  resetStudioQuestionFocusForTests();
  resetQuestionAnsweringForTests();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
  await main.close();
});

const ask = () =>
  main.call("zeke_ask_user", { question: "Who first?", options: ["Small teams", "Banks"] });

const card = () => screen.findByRole("region", { name: "Needs your answer: Who first?" });

const press = async (option: string | null, button: string) => {
  const user = userEvent.setup();
  if (option !== null) {
    await user.click(await within(await card()).findByRole("radio", { name: option }));
  }
  await user.click(await within(await card()).findByRole("button", { name: button }));
};

/** A window on `chatId` that hears from Main, and only what Main says. */
const openWindow = async (chatId: string) => {
  stubZeke({ studioHandlers: main.api });
  await main.show(chatId);
  const { scope } = await main.api.getStudioSnapshot();
  // What came before is in the first snapshot and page.
  let told = main.changed.length;
  render(<StudioPage />);
  const { actions } = studioStore.getState();
  act(() => {
    actions.setScope(scope);
    actions.setVisible(true);
  });
  await vi.waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  await act(() => actions.selectChat(chatId));
  /** Waits until the page says `words`, passing on what Main sends meanwhile. */
  const shows = (words: string) =>
    vi.waitFor(
      () => {
        act(() => {
          for (; told < main.changed.length; told += 1) {
            actions.applyChangedEvent(main.changed[told]!);
          }
        });
        expect(document.querySelector("[data-studio-scroll-viewport]")?.textContent).toContain(
          words,
        );
      },
      { timeout: 10_000, interval: 20 },
    );
  return { shows };
};

describe("a question on its way from an agent to the person and back", () => {
  it("opens while its thread is on show, and turns into the answer", async () => {
    const chatId = await main.makeChat("Launch");
    await main.say(chatId, "Go");
    const { shows } = await openWindow(chatId);
    await ask();
    await shows("Needs your answer");
    await press("Banks", "Continue");
    await shows("You answered · Who first?Banks");
    await main.finish(chatId);
    // The agent reads it in its next turn, and it does not show there again.
    expect(await main.promptOfTurn(2)).toContain('{"answer":"Banks"}');
    await main.finish(chatId);
    await shows("DoneYou answered");
    expect(screen.getAllByText("Banks")).toHaveLength(1);
  });

  it("can be skipped", async () => {
    const chatId = await main.makeChat("Launch");
    await main.say(chatId, "Go");
    await ask();
    const { shows } = await openWindow(chatId);
    await press(null, "Skip");
    await shows("You skipped this question · Who first?");
    expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
  });

  it("says why an answer was not saved, and takes it again", async () => {
    const chatId = await main.makeChat("Launch");
    await main.say(chatId, "Go");
    await ask();
    const { shows } = await openWindow(chatId);
    main.setDiskFull(true);
    await press("Banks", "Continue");
    await vi.waitFor(() => {
      const reasons = screen.getAllByRole("alert").map(({ textContent }) => textContent);
      expect(reasons.filter((words) => words !== "")).toHaveLength(1);
    });
    main.setDiskFull(false);
    await press(null, "Continue");
    await shows("You answered · Who first?Banks");
  });

  it("closes when its thread is stopped, and when the person goes on without it", async () => {
    const chatId = await main.makeChat("Launch");
    const runId = await main.say(chatId, "Go");
    const { shows } = await openWindow(chatId);
    await ask();
    await shows("Needs your answer");
    await main.stop(runId);
    await shows("Closed when the thread was stopped · Who first?");

    await main.say(chatId, "Again");
    await ask();
    await shows("Needs your answer");
    await main.finish(chatId);
    await main.say(chatId, "Never mind");
    await shows("Closed when you went on without answering · Who first?");
    expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
  });

  it("closes after all when the answer is dropped before the agent read it", async () => {
    const chatId = await main.makeChat("Launch");
    await main.runOnlyOneAtOnce();
    await main.say(chatId, "Go");
    await ask();
    await main.finish(chatId);
    await main.say(await main.makeChat("Busy"), "Keep going");
    const { shows } = await openWindow(chatId);
    await press("Banks", "Continue");
    await shows("You answered · Who first?Banks");
    await main.stop(await main.runOf(chatId, 1));
    await shows("Closed when the thread was stopped · Who first?");
    expect(screen.queryByText("Banks")).toBeNull();
  });

  it("waits for the thread above, until that passes it on", async () => {
    const chatId = await main.makeChat("Landing page", await main.makeChat("Launch"));
    await main.say(chatId, "Go");
    const { shows } = await openWindow(chatId);
    await ask();
    await shows("Waiting for “Launch” to answer · Who first?");
    expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
    await main.finish(chatId);
    await main.promptOfTurn(2);
    const page = await main.api.getStudioChatPage(chatId);
    const questionId = page.ok ? page.data.questions?.[0]?.question.id : undefined;
    await main.call("zeke_pass_question_to_person", { questionId });
    await shows("Needs your answer");
  });
});

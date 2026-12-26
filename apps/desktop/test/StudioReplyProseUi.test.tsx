// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioReplyProse } from "../src/renderer/components/studio/studio-reply-prose.tsx";
import {
  resetStudioReplyPaceForTests,
  type StudioProseState,
} from "../src/renderer/lib/useStudioReplyPace.ts";

/** A reply on screen while it is written, left and come back to, and at its end. */

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  resetStudioReplyPaceForTests();
  vi.useRealTimers();
});

const prose = (text: string, state: StudioProseState = "writing") => (
  <StudioReplyProse
    proseId="reply"
    text={text}
    state={state}
    onOpenLink={() => undefined}
    resolveLocalLink={() => null}
  />
);
const words = () => document.querySelector("[data-markdown]")?.textContent ?? "";
const liveLine = () => document.querySelector("[data-studio-live-line]");
const pass = (millis: number) => {
  act(() => {
    vi.advanceTimersByTime(millis);
  });
};

describe("a reply that is being written", () => {
  it("shows its finished blocks, a live line, and all of itself once it is written", () => {
    const { rerender } = render(prose("Le"));
    expect(words()).toBe("");
    expect(screen.getByText("More of the reply is on its way.")).toBeTruthy();
    pass(500);
    rerender(prose("Lead with it.\n\nThen the em"));
    expect(words()).toBe("Lead with it.");
    rerender(prose("Lead with it.\n\nThen the email", "done"));
    expect(words()).toBe("Lead with it.Then the email");
    expect(liveLine()).toBeNull();
  });

  it("shows finished sentences once the agent pauses", () => {
    const { rerender } = render(prose("Le"));
    pass(500);
    rerender(prose("Lead with it. Then the"));
    pass(700);
    expect(words()).toBe("");
    pass(100);
    expect(words()).toBe("Lead with it.");
  });

  it("is there at once for who comes back, with nothing taken away", () => {
    const { rerender, unmount } = render(prose("Le"));
    // At a stop all of it shows, also what is no whole sentence.
    rerender(prose("Lead with", "stopped"));
    rerender(prose("Lead with it"));
    expect(words()).toBe("Lead with");
    unmount();
    const back = render(prose("Lead with it. Then"));
    expect(words()).toBe("Lead with it.");
    back.unmount();
    render(prose("Lead with it. Then the email.\n\n- One\n- Two\n- Thr"));
    expect(words()).toBe("Lead with it. Then the email.OneTwo");
  });

  it("keeps what showed at a stop it was opened at, when the writing goes on", () => {
    const { rerender } = render(prose("Whole.\n\nI will now write the file so", "stopped"));
    rerender(prose("Whole.\n\nI will now write the file so"));
    expect(words()).toBe("Whole.I will now write the file so");
    rerender(prose("Whole.\n\nI will now write the file so that"));
    expect(words()).toBe("Whole.I will now write the file so");
  });

  it("keeps it too for who left at the stop, and starts the waits again", () => {
    const { unmount } = render(prose("Whole.\n\nI will now write the file so", "stopped"));
    unmount();
    pass(60_000);
    render(prose("Whole.\n\nI will now write the file so that"));
    expect(words()).toBe("Whole.I will now write the file so");
    const line = liveLine()?.textContent;
    pass(5_000);
    expect(liveLine()?.textContent).toBe(line);
  });

  it("says that a block takes a while", () => {
    render(prose("One.\n\nTwo is"));
    const before = liveLine()?.textContent;
    pass(9_000);
    expect(liveLine()?.textContent).toBe(before);
    pass(1_000);
    expect(liveLine()?.textContent).not.toBe(before);
  });
});

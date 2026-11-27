import type { UnsentMessageView } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import {
  answered,
  decideComposer,
  handOver,
  notAnswered,
  startComposer,
  typeText,
} from "../src/renderer/lib/composerText.ts";

/**
 * One thing that happens to the text box, in the order the component
 * meets them:
 * - `view`: the main process's view about this channel arrives, with its
 *   `unsent` (`undefined`: no view about this channel yet);
 * - `type`: the person changes the text to this;
 * - `send`: Enter or Send;
 * - `answer`: the send's call answers with a view whose `unsent` is this;
 * - `noAnswer`: the send's call gets no answer from the main process.
 */
type Step =
  | { readonly view: UnsentMessageView | null | undefined }
  | { readonly type: string }
  | { readonly send: true }
  | { readonly answer: UnsentMessageView | null }
  | { readonly noAnswer: true };

const sendingView = (text: string): UnsentMessageView => ({
  text,
  status: "sending",
  problem: null,
});
const failedView = (text: string): UnsentMessageView => ({
  text,
  status: "failed",
  problem: "Not sent.",
});

/** Runs `steps` as the component would, rendering after each one. */
function run(draft: string, steps: ReadonlyArray<Step>) {
  let state = startComposer(draft);
  let unsent: UnsentMessageView | null | undefined = undefined;
  const sends: Array<string> = [];
  const render = () => {
    state = decideComposer(state, unsent).state;
  };
  render();
  for (const step of steps) {
    if ("view" in step) {
      unsent = step.view;
    } else if ("type" in step) {
      state = typeText(state, step.type);
    } else if ("send" in step) {
      const decision = decideComposer(state, unsent);
      if (!decision.sending) {
        sends.push(decision.failed === null ? `new: ${state.text}` : "retry");
        state = handOver(state, state.text);
      }
    } else if ("noAnswer" in step) {
      state = notAnswered(state);
    } else {
      // The answer's view is shown first, then the call settles.
      unsent = step.answer;
      render();
      state = answered(state);
    }
    render();
  }
  const decision = decideComposer(state, unsent);
  return {
    shown: decision.shownText,
    sending: decision.sending,
    failed: decision.failed !== null,
    sends,
  };
}

const cases: ReadonlyArray<{
  name: string;
  draft?: string;
  steps: ReadonlyArray<Step>;
  shown: string;
  sending?: boolean;
  failed?: boolean;
  sends?: ReadonlyArray<string>;
}> = [
  {
    name: "nothing known yet: the box keeps its draft",
    draft: "Half written",
    steps: [{ view: undefined }],
    shown: "Half written",
  },
  {
    name: "a normal save empties the box",
    steps: [
      { view: null },
      { type: "Hi" },
      { send: true },
      { view: sendingView("Hi") },
      { answer: null },
    ],
    shown: "",
    sends: ["new: Hi"],
  },
  {
    name: "the text is read-only while it is being sent",
    steps: [{ view: null }, { type: "Hi" }, { send: true }, { view: sendingView("Hi") }],
    shown: "Hi",
    sending: true,
    sends: ["new: Hi"],
  },
  {
    name: "a failure keeps the text and offers Try again",
    steps: [{ view: null }, { type: "Hi" }, { send: true }, { answer: failedView("Hi") }],
    shown: "Hi",
    failed: true,
    sends: ["new: Hi"],
  },
  {
    name: "Try again on the unchanged failed text sends that message again",
    steps: [
      { view: null },
      { type: "Hi" },
      { send: true },
      { answer: failedView("Hi") },
      { send: true },
    ],
    shown: "Hi",
    sending: true,
    // The main process still holds it as failed until its retry starts.
    failed: true,
    sends: ["new: Hi", "retry"],
  },
  {
    name: "a failed text is restored when the channel is reopened",
    steps: [{ view: failedView("Hi") }],
    shown: "Hi",
    failed: true,
  },
  {
    name: "a lost answer later found saved by a reload empties the box",
    steps: [
      { view: null },
      { type: "Lost" },
      { send: true },
      { answer: failedView("Lost") },
      { view: null },
    ],
    shown: "",
    sends: ["new: Lost"],
  },
  {
    name: "a lost answer later found saved keeps the person's edit of the text",
    steps: [
      { view: null },
      { type: "Lost" },
      { send: true },
      { answer: failedView("Lost") },
      { type: "Lost!" },
      { view: null },
    ],
    shown: "Lost!",
    sends: ["new: Lost"],
  },
  {
    name: "a save that finished while another channel was on screen does not bring the text back",
    // The draft was forgotten when it was sent; the box opens again.
    steps: [{ view: undefined }, { view: null }],
    shown: "",
  },
  {
    name: "a box opened while its message is on its way shows it, then empties once saved",
    steps: [{ view: sendingView("On its way") }, { view: null }],
    shown: "",
  },
  {
    name: "the first view about the channel arriving as the answer of the send",
    steps: [{ view: undefined }, { type: "First" }, { send: true }, { answer: null }],
    shown: "",
    sends: ["new: First"],
  },
  {
    name: "the first view about the channel arriving as a failed answer of the send",
    steps: [
      { view: undefined },
      { type: "First" },
      { send: true },
      { answer: failedView("First") },
    ],
    shown: "First",
    failed: true,
    sends: ["new: First"],
  },
  {
    name: "a double Enter before the first push sends once",
    steps: [{ view: null }, { type: "Once" }, { send: true }, { send: true }],
    shown: "Once",
    sending: true,
    sends: ["new: Once"],
  },
  {
    name: "a send the main process did not answer keeps the text, and Enter sends it anew",
    steps: [{ view: null }, { type: "Hi" }, { send: true }, { noAnswer: true }, { send: true }],
    shown: "Hi",
    sending: true,
    sends: ["new: Hi", "new: Hi"],
  },
  {
    name: "a send the main process did not answer leaves the text editable",
    steps: [{ view: null }, { type: "Hi" }, { send: true }, { noAnswer: true }, { type: "Hi!" }],
    shown: "Hi!",
    sends: ["new: Hi"],
  },
  {
    name: "a retry the main process did not answer keeps the failed text and Try again",
    steps: [{ view: failedView("Hi") }, { send: true }, { noAnswer: true }],
    shown: "Hi",
    failed: true,
    sends: ["retry"],
  },
  {
    name: "an edit of a failed text is a new message",
    steps: [{ view: failedView("Hi") }, { type: "Hi!" }, { send: true }],
    shown: "Hi!",
    sending: true,
    sends: ["new: Hi!"],
  },
];

describe("decideComposer", () => {
  it.each(cases)(
    "$name",
    ({ draft = "", steps, shown, sending = false, failed = false, sends = [] }) => {
      expect(run(draft, steps)).toEqual({ shown, sending, failed, sends });
    },
  );

  it("keeps the same state when nothing changed, so the component does not render again", () => {
    const state = decideComposer(startComposer("Hi"), null).state;
    expect(decideComposer(state, null).state).toBe(state);
  });
});

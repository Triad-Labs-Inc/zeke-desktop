import { describe, expect, it } from "vitest";
import {
  closeActionFor,
  makeWindowHiding,
  quitsWhenLastWindowCloses,
} from "../src/main/macOptions/windowClosing.ts";

const calm = { quitting: false, installingUpdate: false };

describe("Closing the window", () => {
  it("hides it on macOS with keep running on", () => {
    expect(closeActionFor({ onMac: true, keepRunning: true, ...calm })).toBe("hide");
  });

  it("closes it on macOS with keep running off", () => {
    expect(closeActionFor({ onMac: true, keepRunning: false, ...calm })).toBe("close");
  });

  it("closes it off macOS, whatever the setting says", () => {
    expect(closeActionFor({ onMac: false, keepRunning: true, ...calm })).toBe("close");
  });

  it("closes it while the app quits (⌘Q, the Dock's Quit, a logout)", () => {
    expect(
      closeActionFor({ onMac: true, keepRunning: true, quitting: true, installingUpdate: false }),
    ).toBe("close");
  });

  it("hides it on macOS when Studio has active runs even with keep running off", () => {
    expect(closeActionFor({ onMac: true, keepRunning: false, hasActiveRuns: true, ...calm })).toBe(
      "hide",
    );
    expect(
      closeActionFor({
        onMac: true,
        keepRunning: false,
        hasActiveRuns: true,
        quitting: true,
        installingUpdate: false,
      }),
    ).toBe("close");
  });

  it("closes it while an update's install closes the windows", () => {
    expect(
      closeActionFor({ onMac: true, keepRunning: true, quitting: false, installingUpdate: true }),
    ).toBe("close");
  });
});

describe("The last window closing", () => {
  it("quits off macOS, and on macOS only with keep running off", () => {
    expect(
      quitsWhenLastWindowCloses({ onMac: false, keepRunning: true, installingUpdate: false }),
    ).toBe(true);
    expect(
      quitsWhenLastWindowCloses({ onMac: false, keepRunning: false, installingUpdate: false }),
    ).toBe(true);
    expect(
      quitsWhenLastWindowCloses({ onMac: true, keepRunning: false, installingUpdate: false }),
    ).toBe(true);
    expect(
      quitsWhenLastWindowCloses({ onMac: true, keepRunning: true, installingUpdate: false }),
    ).toBe(false);
  });

  it("keeps the app alive on macOS while Studio has active runs", () => {
    expect(
      quitsWhenLastWindowCloses({
        onMac: true,
        keepRunning: false,
        hasActiveRuns: true,
        installingUpdate: false,
      }),
    ).toBe(false);
  });

  it("leaves the quit to an update's install, which quits by itself", () => {
    expect(
      quitsWhenLastWindowCloses({ onMac: false, keepRunning: false, installingUpdate: true }),
    ).toBe(false);
    expect(
      quitsWhenLastWindowCloses({ onMac: true, keepRunning: false, installingUpdate: true }),
    ).toBe(false);
  });
});

/** A window that records what was done to it; it leaves full screen only when told. */
const makeFakeWindow = (fullScreen: boolean) => {
  const window = {
    fullScreen,
    hidden: false,
    leavingFullScreen: false,
    isFullScreen: () => window.fullScreen,
    setFullScreen: (on: boolean) => {
      if (!on) window.leavingFullScreen = true;
    },
    hide: () => {
      window.hidden = true;
    },
    /** As macOS does when the exit animation ends. */
    finishLeavingFullScreen: () => {
      window.fullScreen = false;
      window.leavingFullScreen = false;
    },
  };
  return window;
};

describe("Hiding a window", () => {
  it("hides a window at once out of full screen", () => {
    const hiding = makeWindowHiding();
    const window = makeFakeWindow(false);
    hiding.hide(window);
    expect(window.hidden).toBe(true);
  });

  it("leaves full screen first, and hides once that is done", () => {
    const hiding = makeWindowHiding();
    const window = makeFakeWindow(true);
    hiding.hide(window);
    expect(window.leavingFullScreen).toBe(true);
    expect(window.hidden).toBe(false);

    window.finishLeavingFullScreen();
    hiding.leftFullScreen(window);
    expect(window.hidden).toBe(true);
  });

  it("does not hide a window shown again while it left full screen", () => {
    const hiding = makeWindowHiding();
    const window = makeFakeWindow(true);
    hiding.hide(window);
    // The Dock icon clicked during the exit animation.
    hiding.showing(window);
    window.finishLeavingFullScreen();
    hiding.leftFullScreen(window);
    expect(window.hidden).toBe(false);
  });

  it("hides only once for two closes, and never for leaving full screen by itself", () => {
    const hiding = makeWindowHiding();
    const closedTwice = makeFakeWindow(true);
    let hides = 0;
    closedTwice.hide = () => {
      hides += 1;
    };
    hiding.hide(closedTwice);
    hiding.hide(closedTwice);
    hiding.leftFullScreen(closedTwice);
    hiding.leftFullScreen(closedTwice);
    expect(hides).toBe(1);

    const leftByHand = makeFakeWindow(true);
    leftByHand.finishLeavingFullScreen();
    hiding.leftFullScreen(leftByHand);
    expect(leftByHand.hidden).toBe(false);
  });
});

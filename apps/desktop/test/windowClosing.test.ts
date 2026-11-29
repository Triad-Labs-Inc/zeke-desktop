import { describe, expect, it } from "vitest";
import { closeActionFor, quitsWhenLastWindowCloses } from "../src/main/macOptions/windowClosing.ts";

const booleans = [true, false] as const;

describe("Closing the window", () => {
  it("hides it only on macOS with keep running on, and no quit or install under way", () => {
    for (const onMac of booleans) {
      for (const keepRunning of booleans) {
        for (const quitting of booleans) {
          for (const installingUpdate of booleans) {
            const expected =
              onMac && keepRunning && !quitting && !installingUpdate ? "hide" : "close";
            expect(closeActionFor({ onMac, keepRunning, quitting, installingUpdate })).toBe(
              expected,
            );
          }
        }
      }
    }
  });

  it("lets ⌘Q, the Dock's Quit, a logout and an update's install close it", () => {
    expect(
      closeActionFor({ onMac: true, keepRunning: true, quitting: true, installingUpdate: false }),
    ).toBe("close");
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

  it("leaves the quit to an update's install, which quits by itself", () => {
    for (const onMac of booleans) {
      for (const keepRunning of booleans) {
        expect(quitsWhenLastWindowCloses({ onMac, keepRunning, installingUpdate: true })).toBe(
          false,
        );
      }
    }
  });
});

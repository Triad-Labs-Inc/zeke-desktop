import { afterEach, describe, expect, it, vi } from "vitest";
import { AudienceWindowChannel } from "../src/audienceWindowIpc.ts";
import { PresenterWindowChannel } from "../src/presenterWindowIpc.ts";

/**
 * What each presentation window can reach: its preload's one global, and
 * through it only its own calls. Electron is replaced by a recorder.
 */
type ExposedApi = Readonly<Record<string, (...args: Array<unknown>) => unknown>>;
const exposed = new Map<string, ExposedApi>();
const invoked: Array<string> = [];
const sent: Array<string> = [];
const listened: Array<string> = [];

vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, api: ExposedApi) => exposed.set(name, api),
  },
  ipcRenderer: {
    invoke: async (channel: string) => {
      invoked.push(channel);
      return null;
    },
    send: (channel: string) => void sent.push(channel),
    on: (channel: string) => void listened.push(channel),
    off: () => undefined,
  },
}));

afterEach(() => {
  exposed.clear();
  invoked.length = 0;
  sent.length = 0;
  listened.length = 0;
  vi.resetModules();
});

const call = (api: ExposedApi | undefined, name: string, ...args: Array<unknown>) => {
  const method = api?.[name];
  if (method === undefined) {
    throw new Error(`${name} is not exposed`);
  }
  return method(...args);
};

describe("the audience window's preload", () => {
  it("exposes only the slide on screen, moving and ending", async () => {
    await import("../src/preload/slidesAudience.ts");
    expect([...exposed.keys()]).toEqual(["zekeAudience"]);
    const api = exposed.get("zekeAudience");
    expect(Object.keys(api ?? {}).toSorted()).toEqual([
      "end",
      "jump",
      "load",
      "onSlideChanged",
      "step",
    ]);
    await call(api, "load");
    call(api, "onSlideChanged", () => undefined);
    call(api, "step", 1);
    call(api, "end");
    expect(invoked).toEqual([AudienceWindowChannel.load]);
    expect(listened).toEqual([AudienceWindowChannel.slideChanged]);
    expect(sent).toEqual([AudienceWindowChannel.step, AudienceWindowChannel.end]);
  });
});

describe("the presenter window's preload", () => {
  it("exposes the presenter's calls and nothing of the app's", async () => {
    await import("../src/preload/slidesPresenter.ts");
    expect([...exposed.keys()]).toEqual(["zekePresenter"]);
    const api = exposed.get("zekePresenter");
    expect(Object.keys(api ?? {}).toSorted()).toEqual([
      "end",
      "jump",
      "load",
      "onSlideChanged",
      "step",
      "swapScreens",
    ]);
    await call(api, "load");
    expect(invoked).toEqual([PresenterWindowChannel.load]);
  });
});

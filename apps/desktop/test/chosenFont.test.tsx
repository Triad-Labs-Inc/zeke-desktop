// @vitest-environment jsdom
import type { AppearanceViewEncoded } from "@zeke/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { followChosenFont } from "../src/renderer/lib/chosenFont.ts";
import { stubZeke, systemAppearance } from "./fakeZeke.tsx";

const shownFont = () => document.documentElement.dataset["font"];
const withFont = (font: AppearanceViewEncoded["font"]) => ({ ...systemAppearance, font });

describe("the chosen font", () => {
  let stop: (() => void) | undefined;
  beforeEach(() => {
    document.documentElement.dataset["font"] = "default";
  });
  afterEach(() => {
    stop?.();
    delete document.documentElement.dataset["font"];
  });

  it("is asked for as the page starts, then follows each choice", async () => {
    const zeke = stubZeke({ appearance: withFont("mono") });
    stop = followChosenFont();
    await expect.poll(shownFont).toBe("mono");
    zeke.pushAppearance(withFont("opendyslexic"));
    expect(shownFont()).toBe("opendyslexic");
  });

  it("keeps a choice made while the page was asking", async () => {
    const zeke = stubZeke({ appearance: withFont("mono") });
    const answer = Promise.withResolvers<AppearanceViewEncoded>();
    window.zeke.getAppearance = () => answer.promise;
    stop = followChosenFont();
    zeke.pushAppearance(withFont("opendyslexic"));
    answer.resolve(withFont("mono"));
    await answer.promise;
    expect(shownFont()).toBe("opendyslexic");
  });
});

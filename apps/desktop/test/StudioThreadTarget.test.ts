import { type RunnerProviderCapability, type RunTarget, type StudioProvider } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import { studioMailLimit } from "../src/main/studio/studioMailFormat.ts";
import { chooseThreadTarget } from "../src/main/studio/studioThreadTarget.ts";
import { makeZekeToolActivities } from "../src/runner/zekeToolActivity.ts";
import { studioThreadBriefMaxLength } from "@zeke/shared/studioState";

const ready = (
  provider: StudioProvider,
  over: Partial<RunnerProviderCapability> = {},
): RunnerProviderCapability => ({
  provider,
  providerInstanceId: `${provider}:work`,
  status: "ready",
  binaryPath: null,
  version: null,
  minimumVersion: null,
  configDir: null,
  models: [],
  modelInfos: [
    { id: `${provider}-small`, label: "Small", description: null },
    { id: `${provider}-big`, label: "Big One", description: null, isDefault: true },
  ],
  authCommand: null,
  installCommand: null,
  detail: null,
  ...over,
});
const parent: RunTarget = {
  provider: "codex",
  providerInstanceId: "codex:mine",
  model: "codex-small",
  options: { permissionMode: "auto", reasoningEffort: "high" },
};
const all = [ready("codex"), ready("claude-code"), ready("antigravity"), ready("pi")];
const choose = (
  wish: Omit<Parameters<typeof chooseThreadTarget>[2], "readOnly">,
  readOnly = false,
) => chooseThreadTarget(parent, all, { ...wish, readOnly });

const whyNot = ({ provider }: RunnerProviderCapability) =>
  provider === "antigravity" || provider === "codex" ? `Not ${provider}.` : null;

describe("chooseThreadTarget", () => {
  it("takes after the parent, options and all, even before the computer was looked at", () => {
    expect(choose({})).toEqual({ ok: true, target: parent, notes: [] });
    expect(chooseThreadTarget(parent, [], { readOnly: false })).toEqual({
      ok: true,
      target: parent,
      notes: [],
    });
  });

  it("takes another provider's usual model, or the one named by its ID or name", () => {
    expect(choose({ provider: "claude-code" })).toMatchObject({
      target: {
        provider: "claude-code",
        providerInstanceId: "claude-code:work",
        model: "claude-code-big",
        options: { permissionMode: "allow_edits" },
      },
      notes: ["It has the permission mode allow_edits, because claude-code has no auto."],
    });
    // Another model has options of its own.
    expect(choose({ model: "big one" })).toMatchObject({
      target: { model: "codex-big", options: { permissionMode: "auto" } },
    });
    expect(JSON.stringify(choose({ model: "big one" }))).not.toContain("reasoningEffort");
  });

  it("refuses what isn't there and says what is, never another in its place", () => {
    expect(choose({ provider: "opencode" })).toEqual({
      ok: false,
      message:
        "opencode isn't ready on this computer. Ready here: codex, claude-code, antigravity, pi. Name one as `provider`.",
    });
    expect(choose({ provider: "pi", model: "codex-big" })).toEqual({
      ok: false,
      message: 'pi has no model "codex-big" on this computer. It has: pi-small, pi-big.',
    });
    const signedOut = [ready("codex"), ready("pi", { status: "signed_out" })];
    expect(chooseThreadTarget(parent, signedOut, { provider: "pi", readOnly: false }).ok).toBe(
      false,
    );
    const unknown = [ready("pi", { modelInfos: [] })];
    expect(chooseThreadTarget(parent, unknown, { provider: "pi", readOnly: false }).ok).toBe(false);
  });

  it("only ever narrows the access", () => {
    expect(choose({ permissionMode: "supervised" })).toMatchObject({
      target: { options: { permissionMode: "supervised" } },
      notes: [],
    });
    expect(choose({ permissionMode: "full_access" })).toMatchObject({
      target: { options: { permissionMode: "auto" } },
    });
    expect(choose({ permissionMode: "full_access" }, true)).toMatchObject({
      target: { options: { permissionMode: "supervised" } },
      notes: [],
    });
  });

  it("says why an agent can't be used, and which ones can", () => {
    // The parent's own provider is no exception: nothing else is taken in its place.
    expect(chooseThreadTarget(parent, all, { readOnly: true, whyNot })).toEqual({
      ok: false,
      message: "Not codex. Agents that can review here: claude-code, pi. Name one as `provider`.",
    });
    expect(chooseThreadTarget(parent, all, { readOnly: true, whyNot: () => "No." })).toEqual({
      ok: false,
      message: "No. No agent on this computer can review right now.",
    });
    // One nobody looked at yet may be too old to review.
    expect(chooseThreadTarget(parent, [], { readOnly: true, whyNot }).ok).toBe(false);
  });
});

describe("zeke_start_thread", () => {
  it("takes no brief a run would be given only part of", () => {
    expect(studioThreadBriefMaxLength).toBeLessThan(studioMailLimit.maxCharsEach);
  });

  it.each([
    "mcp__studio_documents__zeke_start_thread",
    "zeke_start_thread",
    "mcp(studio_documents/zeke_start_thread)",
    "studio_documents_zeke_start_thread",
  ])("reads plainly in the conversation as %s", (name) => {
    const { describe: titled } = makeZekeToolActivities("own");
    const item = {
      id: "step",
      kind: "tool",
      title: name,
      detail: "{}",
      status: "running",
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: null,
    } as const;
    const input = { title: "Landing page", brief: "Build it" };
    expect(titled(item, { name, input })).toMatchObject({
      title: "Started “Landing page”",
      detail: null,
    });
  });
});

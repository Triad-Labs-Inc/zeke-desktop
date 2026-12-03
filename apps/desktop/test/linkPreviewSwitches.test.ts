import { assert, describe, it } from "@effect/vitest";
import type { AccountWorkspaces } from "@zeke/shared";
import { followLinkPreviewSwitches } from "../src/main/messages/linkPreviewSwitches.ts";

const accountOf = (
  accountId: string,
  workspaces: ReadonlyArray<readonly [string, boolean | undefined]>,
): AccountWorkspaces => ({
  accountId,
  status: "loaded",
  workspaces: workspaces.map(([id, linkPreviews]) => ({
    id,
    name: id,
    role: "member",
    ...(linkPreviews === undefined ? {} : { linkPreviews }),
  })),
});

describe("followLinkPreviewSwitches", () => {
  it("notes the workspaces off at the first look and turns nothing on", () => {
    const first = followLinkPreviewSwitches(undefined, [
      accountOf("ada", [
        ["engine", false],
        ["compilers", true],
      ]),
    ]);
    assert.deepStrictEqual(first.switches.off, [{ accountId: "ada", workspaceId: "engine" }]);
    assert.deepStrictEqual(first.turnedOn, []);
    assert.isFalse(first.changed);
  });

  it("turns on a workspace that was off and now says on, through that account only", () => {
    const before = { off: [{ accountId: "ada", workspaceId: "engine" }] };
    const after = followLinkPreviewSwitches(before, [
      accountOf("ada", [["engine", true]]),
      accountOf("grace", [["engine", false]]),
    ]);
    assert.deepStrictEqual(after.turnedOn, [{ accountId: "ada", workspaceId: "engine" }]);
    assert.deepStrictEqual(after.switches.off, [{ accountId: "grace", workspaceId: "engine" }]);
    assert.isTrue(after.changed);
  });

  it("keeps a workspace not listed now, and one that says nothing turns nothing on", () => {
    const before = {
      off: [
        { accountId: "ada", workspaceId: "engine" },
        { accountId: "ada", workspaceId: "compilers" },
      ],
    };
    const after = followLinkPreviewSwitches(before, [accountOf("ada", [["compilers", undefined]])]);
    assert.deepStrictEqual(after.turnedOn, []);
    assert.deepStrictEqual(after.switches.off, [{ accountId: "ada", workspaceId: "engine" }]);
    assert.isTrue(after.changed);
    const again = followLinkPreviewSwitches(after.switches, [accountOf("ada", [])]);
    assert.isFalse(again.changed);
    assert.deepStrictEqual(again.switches.off, after.switches.off);
  });

  it("says changed when a workspace turns off", () => {
    const after = followLinkPreviewSwitches({ off: [] }, [accountOf("ada", [["engine", false]])]);
    assert.isTrue(after.changed);
    assert.deepStrictEqual(after.turnedOn, []);
  });
});

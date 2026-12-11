// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocEncoded, DocsAnswer } from "../src/docsIpc.ts";
import { useDocs } from "../src/renderer/lib/useDocs.ts";
import type { AccountWorkspace } from "../src/renderer/lib/workspaces.ts";
import { channelsView, engineDocs, engineId, oneAccount, workspacesAs } from "./docsFixtures.tsx";
import { adaAccount, stubZeke } from "./fakeZeke.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engine: AccountWorkspace = {
  accountId: adaAccount.id,
  workspace: { id: engineId, name: "Analytical Engine", role: "member" },
};
const lab: AccountWorkspace = {
  accountId: adaAccount.id,
  workspace: { id: "w-lab", name: "Difference Lab", role: "member" },
};

describe("A docs action that fails after the person switched workspace", () => {
  it("shows its sentence in neither workspace", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([]),
    });
    const answer = Promise.withResolvers<DocsAnswer<DocEncoded>>();
    const moveDoc = vi.spyOn(window.zeke, "moveDoc").mockReturnValue(answer.promise);
    const { result, rerender } = renderHook(({ entry }) => useDocs(entry), {
      initialProps: { entry: engine },
    });

    let moved: Promise<boolean> | undefined;
    act(() => {
      moved = result.current.moveDoc("d-notes", null);
    });
    rerender({ entry: lab });
    await act(async () => {
      answer.resolve({ status: "error", message: "Zeke could not move that doc." });
      await moved;
    });
    expect(result.current.notice).toBeNull();
    rerender({ entry: engine });
    expect(result.current.notice).toBeNull();

    // A failure in the workspace on screen still says so.
    moveDoc.mockResolvedValue({ status: "error", message: "Zeke could not move that doc." });
    await act(async () => {
      await result.current.moveDoc("d-notes", null);
    });
    expect(result.current.notice).toBe("Zeke could not move that doc.");
  });
});

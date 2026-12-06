// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  sidebarKeySaveDelayMillis,
  sidebarWidthAfterKey,
} from "../src/renderer/lib/useSidebarWidth.ts";
import {
  adaAccount,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/**
 * The sidebar's right edge: its width from the main process, the keys and
 * a drag, each finished change remembered through `setSidebarWidth`.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "w-engine";

/** Ada in the Analytical Engine: the sidebar shows only beside a workspace. */
const show = async (sidebarWidth?: number) => {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: {
      ...emptyWorkspaces,
      accounts: [
        {
          accountId: adaAccount.id,
          status: "loaded",
          workspaces: [{ id: engineId, name: "Analytical Engine", role: "owner" }],
        },
      ],
      selected: { accountId: adaAccount.id, workspaceId: engineId },
    },
    ...(sidebarWidth === undefined ? {} : { sidebarWidth }),
  });
  render(<App />);
  const handle = await screen.findByRole("separator", { name: "Resize sidebar" });
  // The handle sits on the sidebar column's edge.
  const column = handle.parentElement!;
  return { zeke, handle, column };
};

describe("sidebarWidthAfterKey", () => {
  it("moves by 8 (40 with Shift) within 240 to 360, Home and End to the ends, Enter to 300", () => {
    expect(sidebarWidthAfterKey(300, "ArrowRight", false)).toBe(308);
    expect(sidebarWidthAfterKey(300, "ArrowLeft", true)).toBe(260);
    expect(sidebarWidthAfterKey(356, "ArrowRight", false)).toBe(360);
    expect(sidebarWidthAfterKey(244, "ArrowLeft", true)).toBe(240);
    expect(sidebarWidthAfterKey(300, "Home", false)).toBe(240);
    expect(sidebarWidthAfterKey(300, "End", false)).toBe(360);
    expect(sidebarWidthAfterKey(250, "Enter", false)).toBe(300);
    expect(sidebarWidthAfterKey(300, "a", false)).toBeUndefined();
  });
});

describe("The sidebar's edge", () => {
  it("opens at 300, a focusable vertical separator that says its width and limits", async () => {
    const { handle, column } = await show();
    expect(column.style.width).toBe("300px");
    expect(handle.getAttribute("aria-orientation")).toBe("vertical");
    expect(handle.getAttribute("aria-valuenow")).toBe("300");
    expect(handle.getAttribute("aria-valuemin")).toBe("240");
    expect(handle.getAttribute("aria-valuemax")).toBe("360");
    expect(handle.tabIndex).toBe(0);
  });

  it("opens at the width remembered on this computer", async () => {
    const { column } = await show(332);
    expect(column.style.width).toBe("332px");
  });

  it("moves with the keys, and remembers the width a moment after the last key", async () => {
    const { zeke, handle, column } = await show();
    vi.useFakeTimers();
    try {
      act(() => handle.focus());
      fireEvent.keyDown(handle, { key: "ArrowRight" });
      fireEvent.keyDown(handle, { key: "ArrowRight", shiftKey: true });
      expect(column.style.width).toBe("348px");
      fireEvent.keyDown(handle, { key: "End" });
      fireEvent.keyDown(handle, { key: "ArrowRight" });
      expect(handle.getAttribute("aria-valuenow")).toBe("360");
      // Held keys write nothing until they stop.
      expect(zeke.sidebarWidthCalls).toEqual([]);
      act(() => {
        vi.advanceTimersByTime(sidebarKeySaveDelayMillis);
      });
      expect(zeke.sidebarWidthCalls).toEqual([360]);
      fireEvent.keyDown(handle, { key: "Home" });
      expect(column.style.width).toBe("240px");
      act(() => {
        vi.advanceTimersByTime(sidebarKeySaveDelayMillis - 1);
      });
      expect(zeke.sidebarWidthCalls).toEqual([360]);
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(zeke.sidebarWidthCalls).toEqual([360, 240]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a drag that ends before a key's save win, the key's save never coming", async () => {
    const { zeke, handle, column } = await show();
    vi.useFakeTimers();
    try {
      handle.setPointerCapture = () => {};
      handle.releasePointerCapture = () => {};
      handle.hasPointerCapture = () => true;
      fireEvent.keyDown(handle, { key: "End" });
      fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 360 });
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 280 });
      fireEvent.pointerUp(handle, { pointerId: 1, clientX: 280 });
      expect(column.style.width).toBe("280px");
      act(() => {
        vi.advanceTimersByTime(sidebarKeySaveDelayMillis);
      });
      expect(zeke.sidebarWidthCalls).toEqual([280]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows a drag within its limits, and remembers the width only when the press ends", async () => {
    const { zeke, handle, column } = await show();
    // jsdom has no pointer capture.
    handle.setPointerCapture = () => {};
    handle.releasePointerCapture = () => {};
    handle.hasPointerCapture = () => true;
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 360 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 380 });
    expect(column.style.width).toBe("320px");
    expect(handle.getAttribute("aria-valuenow")).toBe("320");
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 900 });
    expect(column.style.width).toBe("360px");
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 0 });
    expect(column.style.width).toBe("240px");
    expect(zeke.sidebarWidthCalls).toEqual([]);
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 340 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 340 });
    expect(column.style.width).toBe("280px");
    expect(zeke.sidebarWidthCalls).toEqual([280]);
    // A double click goes back to 300.
    fireEvent.doubleClick(handle);
    expect(column.style.width).toBe("300px");
    expect(zeke.sidebarWidthCalls).toEqual([280, 300]);
  });

  it("ends a drag back where it started at that width, remembering nothing new", async () => {
    const { zeke, handle, column } = await show();
    handle.setPointerCapture = () => {};
    handle.releasePointerCapture = () => {};
    handle.hasPointerCapture = () => true;
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 300 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 380 });
    expect(column.style.width).toBe("360px");
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 300 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 300 });
    expect(column.style.width).toBe("300px");
    expect(handle.getAttribute("aria-valuenow")).toBe("300");
    expect(zeke.sidebarWidthCalls).toEqual([]);
  });
});

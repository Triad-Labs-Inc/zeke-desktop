// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DocCard,
  DocCardRow,
  OpenDocContext,
} from "../src/renderer/components/doc-message-card.tsx";

afterEach(cleanup);

const row = (startsGroup: boolean) => (
  <ol>
    <DocCardRow
      messageId="m-1"
      docId="d-board"
      title="January board update"
      role="edit"
      authorId="u-maya"
      authorName="Maya Chen"
      sentAt="2026-12-11T10:02:00.000Z"
      when="10:02"
      startsGroup={startsGroup}
      dayHeading={null}
    />
  </ol>
);

describe("a doc card", () => {
  it("shows the doc's title, its role in plain words and Open", async () => {
    const onOpen = vi.fn<() => void>();
    render(<DocCard title="January board update" role="comment" onOpen={onOpen} />);
    expect(screen.getByText("January board update")).toBeTruthy();
    expect(screen.getByText("Doc · Can comment")).toBeTruthy();
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Open January board update" }));
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("says Untitled for a doc with no title", () => {
    render(<DocCard title="" role="view" onOpen={null} />);
    expect(screen.getByText("Untitled")).toBeTruthy();
    expect(screen.getByText("Doc · Can view")).toBeTruthy();
  });

  it("opens the doc from a message list, with who shared it", async () => {
    const openDoc = vi.fn<(docId: string) => void>();
    render(<OpenDocContext value={openDoc}>{row(true)}</OpenDocContext>);
    expect(screen.getByText("Maya Chen")).toBeTruthy();
    expect(screen.getByText("Doc · Can edit")).toBeTruthy();
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Open January board update" }));
    expect(openDoc).toHaveBeenCalledWith("d-board");
  });

  it("draws Open off where nothing can open a doc", () => {
    render(row(false));
    const open = screen.getByRole("button", { name: "Open January board update" });
    expect(open.hasAttribute("disabled") || open.getAttribute("aria-disabled") === "true").toBe(
      true,
    );
  });
});

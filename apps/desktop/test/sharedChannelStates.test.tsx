// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SlackSharedInvite } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SlackSyncLine, type SlackLineState } from "../src/renderer/components/slack-not-sent.tsx";
import {
  SharedChannelMark,
  SlackSharedInviteBanner,
} from "../src/renderer/components/slack-shared-channels.tsx";
import { slackStreamedFileDetail } from "../src/renderer/lib/messageFiles.ts";
import {
  sharedChannelPartnerLabel,
  sharedChannelPartners,
} from "../src/renderer/lib/sharedChannelPartners.ts";

/**
 * A Slack Connect channel's sync states on their own (J9.1b, J9.1c): who
 * it is shared with, its invite banner, a Slack file streamed on demand,
 * and the one-line "Not sent to Slack" band. Names invented.
 */

afterEach(() => {
  cleanup();
});

const invite = (
  status: SlackSharedInvite["status"],
  recipientEmail = "pat@northwind-design.co.uk",
): SlackSharedInvite => ({
  recipientEmail,
  status,
  createdAt: "2026-12-05T12:00:00.000Z",
  resolvedAt: status === "pending" ? null : "2026-12-05T12:05:00.000Z",
});

const person = (company: string | null) => ({
  slackAuthor: { kind: "person" as const, company },
});

describe("who a shared channel is shared with", () => {
  it("names each partner's company once, in the order they first wrote, ignoring apps and blanks", () => {
    expect(
      sharedChannelPartners(
        [
          {},
          person(null),
          person("Acme Design"),
          { slackAuthor: { kind: "app" as const, company: "Robots Inc" } },
          person("  "),
          person(" Globex "),
          person("Acme Design"),
        ],
        invite("accepted"),
      ),
    ).toEqual(["Acme Design", "Globex"]);
  });

  it("falls back on the invite's email domain, unless declined or a personal or reserved address", () => {
    expect(sharedChannelPartners([], invite("pending"))).toEqual(["northwind-design.co.uk"]);
    expect(sharedChannelPartners([person(null)], invite("accepted"))).toEqual([
      "northwind-design.co.uk",
    ]);
    expect(sharedChannelPartners([], invite("declined"))).toEqual([]);
    expect(sharedChannelPartners([], invite("accepted", "pat@gmail.com"))).toEqual([]);
    expect(sharedChannelPartners([], invite("accepted", "pat@example.invalid"))).toEqual([]);
    expect(sharedChannelPartners([], null)).toEqual([]);
    expect(sharedChannelPartners([], undefined)).toEqual([]);
  });

  it("always says Zeke Sync, and says externally while no company is known", () => {
    expect(sharedChannelPartnerLabel([])).toBe("Shared externally · Zeke Sync");
    expect(sharedChannelPartnerLabel(["Acme Design"])).toBe("Shared with Acme Design · Zeke Sync");
    expect(sharedChannelPartnerLabel(["Acme Design", "Globex"])).toBe(
      "Shared with Acme Design, Globex · Zeke Sync",
    );
  });

  it("draws the amber EXT pill, read in words, and the partner line after it", () => {
    const { container, rerender } = render(
      <SharedChannelMark messages={[person("Acme Design")]} sharedInvite={null} />,
    );
    const pill = container.querySelector("[data-slot=badge]");
    expect(pill?.getAttribute("data-variant")).toBe("external");
    expect(pill?.querySelector("[aria-hidden=true]")?.textContent).toBe("EXT");
    expect(pill?.querySelector(".sr-only")?.textContent).toBe("Shared with another company");
    expect(pill?.hasAttribute("title")).toBe(false);
    const line = screen.getByText("Shared with Acme Design · Zeke Sync");
    expect(line.className).toContain("truncate");
    expect(line.className).toContain("text-muted-foreground");
    rerender(<SharedChannelMark messages={[]} sharedInvite={invite("declined")} />);
    expect(screen.getByText("Shared externally · Zeke Sync")).toBeTruthy();
    expect(container.textContent).not.toMatch(/Zeke(?! Sync)/);
  });
});

describe("a Slack Connect invite's banner", () => {
  it("waits calmly on the thread tint with a 1px bottom border and no stripe", () => {
    const { container } = render(<SlackSharedInviteBanner sharedInvite={invite("pending")} />);
    const banner = container.querySelector("[data-shared-invite=pending]")!;
    expect(banner.getAttribute("role")).toBe("status");
    expect(banner.hasAttribute("data-on-tint")).toBe(true);
    expect(banner.className).toContain("bg-thread-tint");
    expect(banner.className).toContain("border-b");
    expect(banner.className).not.toMatch(/border-l/);
    expect(banner.querySelector("[data-slot=status-dot]")?.getAttribute("data-variant")).toBe(
      "working",
    );
    expect(banner.textContent).toContain(
      "Waiting for pat@northwind-design.co.uk to accept the Slack Connect invite.",
    );
  });

  it("says a decline on the danger tint, and nothing once accepted or with no invite", () => {
    const { container, rerender } = render(
      <SlackSharedInviteBanner sharedInvite={invite("declined")} />,
    );
    const banner = container.querySelector("[data-shared-invite=declined]")!;
    expect(banner.className).toContain("bg-pill-danger");
    expect(banner.className).toContain("border-b");
    expect(banner.className).not.toMatch(/border-l/);
    expect(banner.querySelector("[data-slot=status-dot]")?.getAttribute("data-variant")).toBe(
      "attention",
    );
    expect(screen.getByText("Invite declined").className).toContain("text-pill-danger-foreground");
    expect(banner.textContent).toContain(
      "pat@northwind-design.co.uk declined the Slack Connect invite.",
    );
    rerender(<SlackSharedInviteBanner sharedInvite={invite("accepted")} />);
    expect(container.innerHTML).toBe("");
    rerender(<SlackSharedInviteBanner sharedInvite={null} />);
    expect(container.innerHTML).toBe("");
    rerender(<SlackSharedInviteBanner sharedInvite={undefined} />);
    expect(container.innerHTML).toBe("");
  });
});

describe("a Slack file streamed on demand", () => {
  it("says it streams from Slack, after its size and any reason it stays there", () => {
    expect(slackStreamedFileDetail({ size: 300_000_000 })).toBe(
      "300 MB · Streams on demand from Slack",
    );
    expect(slackStreamedFileDetail({ size: null })).toBe("Streams on demand from Slack");
    expect(slackStreamedFileDetail({ size: 1_400_000_000, reason: "too-large" })).toBe(
      "1.4 GB · in Slack, over 1 GB · streams on demand",
    );
    // A reason the card does not word reads as none.
    expect(slackStreamedFileDetail({ size: 2048, reason: "toString" })).toBe(
      "2 KB · Streams on demand from Slack",
    );
  });
});

const renderLine = (
  state: SlackLineState,
  onRetry = vi.fn<(messageId: string) => Promise<void>>(() => Promise.resolve()),
) => {
  const result = render(
    <SlackSyncLine
      messageId="m-1"
      state={state}
      lead="Not sent to Slack."
      doneText="Sent to Slack."
      onRetry={onRetry}
    />,
  );
  const line = (props: SlackLineState) =>
    result.rerender(
      <SlackSyncLine
        messageId="m-1"
        state={props}
        lead="Not sent to Slack."
        doneText="Sent to Slack."
        onRetry={onRetry}
      />,
    );
  return { ...result, onRetry, line };
};

describe("the one-line Slack sync band", () => {
  it("is one hairline band on the danger tint with its dot, lead, reason and Try again", async () => {
    const user = userEvent.setup();
    const { container, onRetry } = renderLine({ kind: "not-sent", reason: null });
    const band = container.querySelector("[data-slack-line=not-sent]")!;
    for (const name of [
      "inline-flex",
      "max-w-full",
      "flex-wrap",
      "rounded-[7px]",
      "border",
      "border-destructive/20",
      "bg-pill-danger",
    ]) {
      expect(band.className.split(" ")).toContain(name);
    }
    expect(band.className).not.toMatch(/border-l/);
    expect(band.querySelector("[data-slot=status-dot]")?.getAttribute("data-variant")).toBe(
      "attention",
    );
    const reason = band.querySelector("p")!;
    expect(reason.className).toContain("text-pill-danger-foreground");
    expect(reason.querySelector(".font-semibold")?.textContent).toBe("Not sent to Slack.");
    const retry = screen.getByRole("button", { name: "Try again" });
    expect(retry.getAttribute("aria-describedby")).toBe(reason.id);
    await user.click(retry);
    expect(onRetry).toHaveBeenCalledWith("m-1");
  });

  it("offers no Try again when only a change in Slack would help", () => {
    renderLine({ kind: "not-sent", reason: "channel-closed" });
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText(/Not sent to Slack\./)).toBeTruthy();
  });

  it("keeps the focus on Try again while it is out, then hands it to the done line", async () => {
    const user = userEvent.setup();
    const { line } = renderLine({ kind: "not-sent", reason: null });
    await user.tab();
    const retry = screen.getByRole("button", { name: "Try again" });
    expect(document.activeElement).toBe(retry);
    act(() => line({ kind: "retrying", reason: null }));
    const pending = screen.getByRole("button", { name: "Trying again…" });
    expect(pending.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(pending);
    act(() => line({ kind: "done" }));
    const done = screen.getByRole("status");
    expect(done.textContent).toBe("Sent to Slack.");
    expect(document.activeElement).toBe(done);
  });
});

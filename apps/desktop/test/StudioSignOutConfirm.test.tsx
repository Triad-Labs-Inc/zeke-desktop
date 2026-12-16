// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSignOutConfirm } from "../src/renderer/components/sign-out-confirm.tsx";
import type { Account } from "../src/renderer/lib/useAccounts.ts";
import type { MessagesController } from "../src/renderer/lib/useMessages.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

const signedInAccount: Account = {
  id: "acct-a",
  email: "alice@example.com",
  name: "Alice",
  status: "signed-in",
};

const emptyMessages: Pick<MessagesController, "view"> = {
  view: undefined,
};

function SignOutHarness({
  account,
  onSignOutNow,
}: {
  readonly account: Account;
  readonly onSignOutNow: (account: Account) => Promise<unknown>;
}) {
  const { signOut, dialog } = useSignOutConfirm(emptyMessages, onSignOutNow, [account]);
  return (
    <div>
      <button type="button" onClick={() => void signOut(account)}>
        Trigger sign out
      </button>
      {dialog}
    </div>
  );
}

describe("SignOutConfirm Studio data removal during ordinary production sign-out", () => {
  afterEach(() => {
    cleanup();
  });

  it("offers unchecked-by-default Studio removal for signed-in accounts and runs sign-out before deleting Studio data when opted in", async () => {
    const callOrder: Array<string> = [];
    const onSignOutNow = vi.fn<(account: Account) => Promise<void>>(async () => {
      callOrder.push("signOut");
    });

    stubZeke({
      studioHandlers: {
        hasStudioAccountData: async () => true,
        deleteStudioAccountData: async (accountId) => {
          callOrder.push(`deleteStudio:${accountId}`);
          return { ok: true, data: { trashedAccount: true } };
        },
      },
    });

    const user = userEvent.setup();
    render(<SignOutHarness account={signedInAccount} onSignOutNow={onSignOutNow} />);

    // 1. Clicking Sign out opens confirmation with unchecked Studio removal checkbox.
    await user.click(screen.getByRole("button", { name: "Trigger sign out" }));
    const checkbox = await screen.findByRole("checkbox");
    expect(checkbox.getAttribute("aria-checked")).not.toBe("true");

    // 2. Confirming WITHOUT checking keeps local Studio files untouched.
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => {
      expect(callOrder).toEqual(["signOut"]);
    });

    // 3. Confirming WITH the checkbox checked runs sign-out FIRST, then deletes Studio data.
    callOrder.length = 0;
    await user.click(screen.getByRole("button", { name: "Trigger sign out" }));
    const checkbox2 = await screen.findByRole("checkbox");
    await user.click(checkbox2);
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => {
      expect(callOrder).toEqual(["signOut", "deleteStudio:acct-a"]);
    });
  });
});

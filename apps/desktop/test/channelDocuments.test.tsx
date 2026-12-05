// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { DocumentAnswer } from "@zeke/shared";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyChannels,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("reports covered messages and keeps a pending draft and its copy ID across retries", async () => {
  const accountId = adaAccount.id;
  const workspaceId = "team";
  const place = { accountId, workspaceId };
  const channel = {
    id: "general",
    name: "general",
    visibility: "public",
    isGeneral: true,
    isInChannel: true,
    isCreator: false,
    memberCount: 2,
    conversation: null,
  } as const;
  const app = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: {
      ...emptyWorkspaces,
      accounts: [
        {
          accountId,
          status: "loaded",
          workspaces: [{ id: workspaceId, name: "Team", role: "member" }],
        },
      ],
      selected: place,
    },
    channels: {
      ...emptyChannels,
      workspace: {
        ...place,
        status: "loaded",
        channels: [channel],
        selectedChannelId: channel.id,
        viewedChannel: null,
        people: null,
        browse: null,
        candidates: null,
      },
    },
  });
  const pending = Promise.withResolvers<DocumentAnswer>();
  const api = vi
    .spyOn(window.zeke, "documents")
    .mockResolvedValueOnce({ kind: "Documents", items: [] })
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(null);
  const user = userEvent.setup();
  const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
  render(<App />);
  await click("Docs");
  await click("Expand");
  await waitFor(() => expect(app.channelPageReports.at(-1)).toBe(false));
  await click("New doc");
  await user.type(screen.getByLabelText("Document title"), "Launch");
  await user.type(screen.getByLabelText("Document Markdown"), "Thursday");
  await click("Save version");
  await click("Close docs");
  await waitFor(() => expect(app.channelPageReports.at(-1)).toBe(true));
  await click("Docs");
  expect(screen.getByDisplayValue("Thursday")).toBeTruthy();
  pending.resolve({ kind: "Conflict" });
  await click("Save as new doc");
  await click("Save version");
  expect(api.mock.calls[3]?.[3]).toEqual(api.mock.calls[2]?.[3]);
  expect(api.mock.calls[2]?.[3]).not.toEqual(api.mock.calls[1]?.[3]);
});

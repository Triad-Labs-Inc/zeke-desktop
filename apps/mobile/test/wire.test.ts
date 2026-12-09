import {
  AcceptedInvite as SharedAcceptedInvite,
  acceptInvitePath,
  CurrentUser as SharedCurrentUser,
  currentUserPath,
  InvitePreview as SharedInvitePreview,
  invitePreviewPath,
  Workspace as SharedWorkspace,
  WorkspaceList as SharedWorkspaceList,
  WorkspaceName,
  workspacesPath,
} from "@zeke/shared";
import { Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { apiPaths } from "../src/lib/apiClient.ts";
import {
  type AcceptedInvite,
  type CurrentUser,
  type InvitePreview,
  readAcceptedInvite,
  readCurrentUser,
  readInvitePreview,
  readWorkspace,
  readWorkspaceList,
  type Workspace,
  type WorkspaceList,
} from "../src/lib/wire.ts";
import { workspaceNameProblem } from "../src/lib/workspaceName.ts";
import { acmeWorkspace } from "./fakes.ts";

/**
 * The app reads the server's answers without bundling Effect, so its types
 * and checks are written out (`src/lib/wire.ts`). These tests hold them to
 * the shared Schemas: the types at `pnpm typecheck`, the checks here.
 */
describe("wire contracts", () => {
  it("has types every server answer fits, and that fit the server's types", () => {
    expectTypeOf<SharedCurrentUser>().toExtend<CurrentUser>();
    expectTypeOf<CurrentUser>().toExtend<SharedCurrentUser>();
    expectTypeOf<SharedWorkspace>().toExtend<Workspace>();
    expectTypeOf<Workspace>().toExtend<SharedWorkspace>();
    expectTypeOf<SharedWorkspaceList>().toExtend<WorkspaceList>();
    expectTypeOf<SharedInvitePreview>().toExtend<InvitePreview>();
    expectTypeOf<InvitePreview>().toExtend<SharedInvitePreview>();
    expectTypeOf<SharedAcceptedInvite>().toExtend<AcceptedInvite>();
  });

  it("calls the shared paths", () => {
    expect(apiPaths.currentUser).toBe(currentUserPath);
    expect(apiPaths.workspaces).toBe(workspacesPath);
    expect(apiPaths.invitePreview).toBe(invitePreviewPath);
    expect(apiPaths.acceptInvite).toBe(acceptInvitePath);
  });

  it("accepts what the shared Schemas encode, ignoring fields it does not use", () => {
    const workspace = Schema.encodeSync(SharedWorkspace)({
      ...acmeWorkspace,
      linkPreviews: false,
      messageRetention: "forever",
      iconVersion: 2,
    });
    expect(readWorkspace(workspace)).toEqual({ ...acmeWorkspace, iconVersion: 2 });
    const list = Schema.encodeSync(SharedWorkspaceList)({
      _tag: "WorkspaceList",
      workspaces: [acmeWorkspace],
    });
    expect(readWorkspaceList(list)?.workspaces).toEqual([acmeWorkspace]);
    const accepted = Schema.encodeSync(SharedAcceptedInvite)({
      _tag: "AcceptedInvite",
      workspace: acmeWorkspace,
      alreadyMember: false,
    });
    expect(readAcceptedInvite(accepted)).toEqual(accepted);
    const preview = Schema.encodeSync(SharedInvitePreview)({
      _tag: "InvitePreview",
      workspaceName: "Acme",
      role: "guest",
    });
    expect(readInvitePreview(preview)).toEqual(preview);
  });

  it("refuses what the shared Schemas refuse", () => {
    const samples: ReadonlyArray<unknown> = [
      { ...acmeWorkspace, role: "superuser" },
      { ...acmeWorkspace, id: "not-a-uuid" },
      { ...acmeWorkspace, iconVersion: 0 },
      { ...acmeWorkspace, iconVersion: 1.5 },
      { ...acmeWorkspace, _tag: "Channel" },
      { ...acmeWorkspace, name: 7 },
      null,
      [acmeWorkspace],
    ];
    const sharedAccepts = Schema.is(SharedWorkspace);
    for (const sample of samples) {
      expect({ sample, shared: sharedAccepts(sample), app: readWorkspace(sample) }).toEqual({
        sample,
        shared: false,
        app: undefined,
      });
    }
    expect(
      readInvitePreview({ _tag: "InvitePreview", workspaceName: "Acme", role: "owner" }),
    ).toBeUndefined();
    expect(readCurrentUser({ _tag: "CurrentUser", id: "a", name: "Ada" })).toBeUndefined();
  });

  it("checks workspace names exactly as the server's WorkspaceName does", () => {
    const decodes = Schema.is(Schema.toType(WorkspaceName));
    const samples = [
      "Acme",
      "  Acme  ",
      "",
      "   ",
      "a".repeat(80),
      "a".repeat(81),
      "Ünïcödé 名前",
      "👩‍💻 team",
      "evil\u202Ename",
      "tab\there",
      "line\u2028break",
      "\u200B",
      "!!!",
    ];
    for (const sample of samples) {
      const trimmed = sample.trim();
      expect({ sample, app: workspaceNameProblem(sample) === undefined }).toEqual({
        sample,
        app: decodes(trimmed),
      });
    }
  });
});

import { createApiClient } from "../src/lib/apiClient.ts";
import type { Channel, ChannelList, Member, WorkspaceRole } from "../src/lib/wire.ts";
import type { ManagementServices } from "../src/state/managementServices.ts";
import type { WorkspaceBinding, WorkspaceSnapshot } from "../src/state/workspaceController.ts";
import { fakeHub, serverOrigin, workspaceSnapshot } from "./chatServer.ts";
import { ada, acmeWorkspace, designWorkspace, fakeFetch, json, noWait } from "./fakes.ts";

/** A path under Acme's workspace. */
const path = (tail: string) => `/api/workspaces/${acmeWorkspace.id}${tail}`;

/**
 * A server that answers each `METHOD /path` as the test says, can hold an
 * answer until the test lets it go, and a workspace hub that records the
 * lists and channels the management controllers hand it.
 */
export const managementSetup = (
  options: {
    readonly role?: WorkspaceRole | null;
    readonly snapshot?: Partial<WorkspaceSnapshot>;
    readonly now?: number;
  } = {},
) => {
  const answers = new Map<string, () => Response>();
  const holding = new Set<string>();
  const held = new Map<string, Array<() => void>>();
  const { fetch, requests } = fakeFetch(async (request) => {
    const key = `${request.method} ${request.url.slice(serverOrigin.length)}`;
    if (holding.has(key)) {
      await new Promise<void>((resolve) => {
        held.set(key, [...(held.get(key) ?? []), resolve]);
      });
    }
    return answers.get(key)?.() ?? json(404, {});
  });
  const api = createApiClient({
    serverOrigin,
    scheme: "zeke-mobile",
    fetch,
    sleep: noWait,
    getRetries: 0,
  });
  const base = fakeHub(workspaceSnapshot(options.snapshot));
  const applied: Array<ChannelList> = [];
  const put: Array<Channel> = [];
  const putPeople: Array<Member | ReadonlyArray<Member>> = [];
  const hub = {
    ...base,
    favoriteVersion: () => 0,

    applyChannelList: (list: ChannelList) => {
      applied.push(list);
      base.setSnapshot({ channels: list.channels });
    },
    putMember: (member: Member) => {
      putPeople.push(member);
      base.setSnapshot({
        members: base.snapshot.members.map((item) =>
          item.userId === member.userId ? member : item,
        ),
      });
    },
    putMembers: (members: ReadonlyArray<Member>) => {
      putPeople.push(members);
      base.setSnapshot({ members });
    },
    putChannel: (channel: Channel) => {
      put.push(channel);
      const known = base.snapshot.channels.some(({ id }) => id === channel.id);
      if (known) {
        base.setSnapshot({
          channels: base.snapshot.channels.map((item) => (item.id === channel.id ? channel : item)),
        });
      } else if (channel.isInChannel !== false) {
        base.setSnapshot({ channels: [...base.snapshot.channels, channel] });
      }
    },
  };
  let role: WorkspaceRole | null = options.role === undefined ? "member" : options.role;
  const ended: Array<string> = [];
  const services: ManagementServices = {
    api,
    workspace: hub,
    workspaceRole: () => role,
    now: () => options.now ?? Date.parse("2026-12-10T12:00:00.000Z"),
    onSessionEnded: (accountId) => ended.push(accountId),
  };
  return {
    services,
    hub,
    applied,
    put,
    putPeople,
    ended,
    requests,
    path,
    setRole: (next: WorkspaceRole | null) => {
      role = next;
    },
    /** Answers `key` (`METHOD /api/…`) with `body`, at `status`. */
    answer: (key: string, body: unknown, status = 200) => {
      answers.set(key, () => json(status, body));
    },
    hold: (key: string) => {
      holding.add(key);
    },
    release: (key: string) => {
      holding.delete(key);
      for (const resolve of held.get(key) ?? []) {
        resolve();
      }
      held.delete(key);
    },
    /** The requests made so far, as `METHOD /path`. */
    asked: () =>
      requests.map((request) => `${request.method} ${request.url.slice(serverOrigin.length)}`),
  };
};

export const adaInDesign: WorkspaceBinding = {
  accountId: ada.id,
  workspaceId: designWorkspace.id,
  token: "ada-token",
};

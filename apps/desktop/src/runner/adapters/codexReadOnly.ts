import path from "node:path";
import { foldersUpFrom, hasCodexAllowRules } from "../../studio/ownPermissions.ts";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import { canonicalizeFsPath, isRecord } from "./adapterUtils.ts";
import type { CodexPermissionPolicy } from "./codexProtocol.ts";
import type { JsonRpcTransport } from "./jsonRpcTransport.ts";

/**
 * What keeps a Codex thread that may only read to it. Checked against
 * codex-cli 0.180.0 (`readOnlyAgents.ts`).
 *
 * Commands run without asking in Codex's own read-only sandbox, and every
 * request to leave it is denied. (`untrusted`, which `supervised` uses, asks
 * before `cat` too, so such a thread could read nothing.) The sandbox holds
 * neither commands that Codex's rules allow, nor its hooks and MCP servers. So
 * the reviewed folder is untrusted for this thread, which keeps Codex from
 * loading any rule, setting, hook or server in it; the person's own servers,
 * hooks, plugins, apps, sub-agents and the program they have told after each turn
 * (`notify`) are off; and with an allow rule of their own, which nothing turns off,
 * the run is refused.
 */

export const readOnlyCodexPolicy: CodexPermissionPolicy = {
  approvalPolicy: "on-request",
  approvalsReviewer: "user",
  sandbox: "read-only",
  sandboxPolicy: { type: "readOnly", networkAccess: false },
};

export type CodexReadOnlyConfig =
  | { readonly ok: true; readonly config: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly message: string };

const refuse = (message: string): CodexReadOnlyConfig => ({ ok: false, message });

/**
 * The thread config such a run needs, from what Codex says it would load for `workDir`.
 * A thread on Codex that an agent on another harness started (`withoutOwnSetup`) needs it
 * too, but for its sub-agents and web search: they ask no less than Codex itself does.
 */
export const codexConfigWithoutOwnSetup = async (
  transport: Pick<JsonRpcTransport, "request">,
  { workDir, readOnly }: Pick<AdapterRunInput, "workDir" | "readOnly">,
  timeoutMillis: number,
): Promise<CodexReadOnlyConfig> => {
  const cwd = canonicalizeFsPath(workDir);
  const answer = await transport
    .request("config/read", { cwd, includeLayers: true }, timeoutMillis)
    .catch(() => undefined);
  const layers = isRecord(answer) && Array.isArray(answer.layers) ? answer.layers : [];
  if (layers.length === 0) {
    return refuse(
      "Codex didn't say which settings it uses, so Zeke can't keep it to what this thread may do.",
    );
  }
  const untrusted = new Set([...foldersUpFrom(cwd), ...foldersUpFrom(workDir)]);
  const servers = new Set<string>();
  for (const layer of layers) {
    if (!isRecord(layer) || !isRecord(layer.name) || !isRecord(layer.config)) {
      return refuse(
        "Codex uses settings Zeke can't read, so Zeke can't keep it to what this thread may do.",
      );
    }
    const { type, dotCodexFolder, file } = layer.name;
    if (type === "project") {
      if (typeof dotCodexFolder === "string") untrusted.add(path.dirname(dotCodexFolder));
      continue;
    }
    if (typeof file === "string" && hasCodexAllowRules(path.dirname(file))) {
      return refuse(
        "Codex's own rules let some commands run outside its sandbox without asking, which this thread may not do.",
      );
    }
    // One that only an untrusted folder names must not be named here: Codex refuses half a server.
    for (const name of Object.keys(
      isRecord(layer.config.mcp_servers) ? layer.config.mcp_servers : {},
    )) {
      servers.add(name);
    }
  }
  return {
    ok: true,
    config: {
      projects: Object.fromEntries(
        [...untrusted].map((folder) => [folder, { trust_level: "untrusted" }]),
      ),
      features: {
        hooks: false,
        plugins: false,
        apps: false,
        ...(readOnly === true ? { multi_agent: false, multi_agent_v2: false } : {}),
      },
      ...(readOnly === true ? { web_search: "disabled" } : {}),
      notify: [],
      // Asking about each call instead comes to the same: Studio declines what Codex asks that way.
      mcp_servers: Object.fromEntries([...servers].map((name) => [name, { enabled: false }])),
    },
  };
};

/** Both configs as one, with the MCP servers of each. */
export const withCodexConfig = (
  base: Readonly<Record<string, unknown>>,
  more: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => ({
  ...base,
  ...more,
  mcp_servers: {
    ...(isRecord(base.mcp_servers) ? base.mcp_servers : {}),
    ...(isRecord(more.mcp_servers) ? more.mcp_servers : {}),
  },
});

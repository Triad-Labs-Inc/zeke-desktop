/**
 * The apps Zeke knows by the address they publish their identity at. The
 * copy here is the one used: their sites are never asked, so a change or an
 * outage there can neither redirect a sign-in nor stop one. Copied from each
 * `clientId` address on 2026-12-30; Better Auth's stored rows follow this
 * list the first time each app is used after a deploy.
 *
 * ChatGPT's own document prefers signed token requests and also allows none,
 * and it picks what the server offers
 * (https://developers.openai.com/plugins/build/auth), which here is `none`.
 */
export interface KnownApp {
  readonly clientId: string;
  readonly name: string;
  readonly redirectUris: ReadonlyArray<string>;
}

const apps: ReadonlyArray<KnownApp> = [
  {
    clientId: "https://claude.ai/oauth/claude-code-client-metadata",
    name: "Claude Code",
    redirectUris: ["http://localhost/callback", "http://127.0.0.1/callback"],
  },
  {
    clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
    name: "Claude",
    redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
  },
  {
    clientId: "https://chatgpt.com/oauth/codex/client.json",
    name: "Codex",
    redirectUris: ["http://127.0.0.1/callback", "http://localhost/callback"],
  },
  {
    clientId: "https://chatgpt.com/oauth/client.json",
    name: "ChatGPT",
    redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  },
  {
    clientId: "https://vscode.dev/oauth/client-metadata.json",
    name: "Visual Studio Code",
    redirectUris: ["http://127.0.0.1:33418/", "https://vscode.dev/redirect"],
  },
];

export const knownApps: ReadonlyMap<string, KnownApp> = new Map(
  apps.map((app) => [app.clientId, app]),
);

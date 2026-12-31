/**
 * How each app connects to Zeke, from that app's own documentation:
 * https://code.claude.com/docs/en/mcp, https://learn.chatgpt.com/docs/extend/mcp
 * (Codex), https://cursor.com/docs/mcp,
 * https://claude.com/docs/connectors/custom/remote-mcp and
 * https://developers.openai.com/plugins/deploy/connect-chatgpt.
 *
 * A part between backticks is drawn as code.
 */
export interface AddAgentSteps {
  readonly label: string;
  /** What Copy copies, whole. */
  readonly copied: string;
  /** What the copied text is, for Copy's own name. */
  readonly copiedName: string;
  readonly after: ReadonlyArray<string>;
  readonly note?: string;
}

export const addAgentApps = [
  { id: "claude-code", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "cursor", name: "Cursor" },
  { id: "claude", name: "Claude" },
  { id: "chatgpt", name: "ChatGPT" },
  { id: "other", name: "Other" },
] as const;

export type AddAgentApp = (typeof addAgentApps)[number]["id"];

const needsPublicAddress = "It connects from the internet, so this server needs a public address.";

export const addAgentSteps = (app: AddAgentApp, address: string): AddAgentSteps => {
  // Claude and ChatGPT reach the server from their own computers.
  const reachable = address.startsWith("https://");
  // zsh reads the brackets of an IPv6 address as a pattern.
  const typed = address.includes("[") ? `"${address}"` : address;
  switch (app) {
    case "claude-code":
      return {
        label: "Run this in a terminal",
        // Without the scope it is added to the folder the terminal is in only.
        copied: `claude mcp add --transport http --scope user zeke ${typed}`,
        copiedName: "command",
        after: ["Then type `/mcp` in Claude Code and choose zeke to sign in."],
      };
    case "codex":
      return {
        label: "Run this in a terminal",
        copied: `codex mcp add zeke --url ${typed}`,
        copiedName: "command",
        after: ["Then sign in in your browser. If it doesn't open, run `codex mcp login zeke`."],
      };
    case "cursor":
      return {
        label: "Put this in `~/.cursor/mcp.json`",
        copied: JSON.stringify({ mcpServers: { zeke: { url: address } } }, null, 2),
        copiedName: "settings",
        after: [
          "If the file already lists servers, add only the `zeke` part.",
          "Then open Customize in Cursor's sidebar and sign in to zeke.",
        ],
      };
    case "claude":
      return {
        label: "Copy this address",
        copied: address,
        copiedName: "address",
        after: [
          "In Claude, open Customize, then Connectors.",
          "Choose Add, then Add custom connector, and paste the address.",
          "Choose Connect and sign in.",
        ],
        note: reachable
          ? "On a Team or Enterprise plan, an owner adds it first."
          : needsPublicAddress,
      };
    case "chatgpt":
      return {
        label: "Copy this address",
        copied: address,
        copiedName: "address",
        after: [
          "In ChatGPT on the web, open Plugins, choose the plus, then Add custom MCP server.",
          "Name it Zeke, paste the address under Connection and choose OAuth.",
          "Create it, then install it and sign in.",
        ],
        note: reachable
          ? "In a company's ChatGPT, an admin may have to add it or allow it."
          : needsPublicAddress,
      };
    case "other":
      return {
        label: "Give your agent this address",
        copied: address,
        copiedName: "address",
        after: ["Add it as a remote MCP server over HTTP, and sign in when it asks."],
      };
  }
  return app satisfies never;
};

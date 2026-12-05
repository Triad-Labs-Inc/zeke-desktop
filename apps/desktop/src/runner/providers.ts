import type { PersonalProvider } from "@zeke/shared";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export const argumentsFor = (provider: PersonalProvider) =>
  provider === "claude"
    ? [
        "-p",
        "--verbose",
        "--output-format",
        "stream-json",
        "--no-session-persistence",
        "--safe-mode",
        "--restricted",
        "--tools",
        "",
        "--strict-mcp-config",
        "--permission-mode",
        "dontAsk",
      ]
    : [
        "exec",
        "--json",
        "--ephemeral",
        "--skip-git-repo-check",
        "--sandbox",
        "read-only",
        "--ignore-user-config",
        "--ignore-rules",
        "--disable",
        "shell_tool",
        "--disable",
        "unified_exec",
        "--disable",
        "plugins",
        "--disable",
        "apps",
        "--disable",
        "view_image",
        "--disable",
        "image_generation",
        "-c",
        'web_search="disabled"',
        "-",
      ];

// Finder starts the app with a smaller PATH than a login shell. Keep the
// CLI's own home and login, without forwarding Zeke secrets or runtime flags.
export function agentEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const home = homedir();
  const paths = [
    ...(env.PATH ?? "").split(delimiter).filter(isAbsolute),
    join(home, ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS",
  ];
  return {
    HOME: home,
    PATH: paths.join(delimiter),
    LANG: env.LANG,
    CODEX_HOME: env.CODEX_HOME,
    CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR,
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Never forward raw events. They can include commands, reasoning, local
// paths and diagnostics. Codex may emit several messages before turn end.
export function readTurn(provider: PersonalProvider, responding: () => void) {
  let answer = "";
  let complete = false;
  let reported = false;
  return {
    line(line: string) {
      if (!line.trim()) return;
      const event: unknown = JSON.parse(line);
      if (!record(event) || typeof event.type !== "string") throw new Error("Invalid event");
      if (provider === "claude") {
        if (event.type === "assistant" && !reported) {
          reported = true;
          responding();
        }
        if (event.type === "result") {
          if (
            complete ||
            event.subtype !== "success" ||
            event.is_error !== false ||
            typeof event.result !== "string"
          )
            throw new Error("Failed result");
          answer = event.result;
          complete = true;
        }
        return;
      }
      if (
        event.type === "turn.failed" ||
        event.type === "error" ||
        (event.type === "turn.started" && complete)
      )
        throw new Error("Failed turn");
      if (
        event.type === "item.completed" &&
        record(event.item) &&
        event.item.type === "agent_message"
      ) {
        if (complete || typeof event.item.text !== "string") throw new Error("Invalid message");
        answer = event.item.text;
        if (!reported) {
          reported = true;
          responding();
        }
      }
      if (event.type === "turn.completed") complete = true;
    },
    answer: () => (complete && answer.trim() ? answer : undefined),
  };
}

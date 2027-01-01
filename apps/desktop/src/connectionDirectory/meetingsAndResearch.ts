import { awaitingCheck, type DirectoryApp } from "./directoryApp.ts";

const readOn = "2026-12-31";
const category = "Meetings and research";

const granola: DirectoryApp = {
  appId: "granola",
  name: "Granola",
  maker: "Granola",
  url: "https://mcp.granola.ai/mcp",
  state: awaitingCheck,
  source: { urls: ["https://docs.granola.ai/help-center/sharing/integrations/mcp"], readOn },
  category,
  summary: "Meeting notes",
  about: "Your agents can look up what was said and agreed in a meeting.",
  thing: "A meeting note",
  words: ["meetings", "notes", "transcripts", "calls", "minutes", "action items", "recordings"],
  topics: { read: "meetings, transcripts, folders and templates" },
  tryAsking: [
    "“What did we agree with the payments team?”",
    "“Turn the action items from today into issues.”",
  ],
  links: ["notes.granola.ai"],
};

const exa: DirectoryApp = {
  appId: "exa",
  name: "Exa",
  maker: "Exa",
  url: "https://mcp.exa.ai/mcp",
  state: awaitingCheck,
  source: { urls: ["https://exa.ai/docs/reference/exa-mcp"], readOn },
  category,
  summary: "Search the web, no account needed",
  about: "Your agents can search the web, and read the pages they find.",
  thing: "A web page",
  words: ["web search", "internet", "websites", "articles", "news", "google"],
  topics: { read: "web pages and research" },
  tryAsking: [
    "“What changed in the latest version of this library?”",
    "“Compare how others price this.”",
  ],
  links: ["dashboard.exa.ai"],
  packages: { names: ["exa-js", "exa-py"], says: "searches the web with Exa" },
};

const fireflies: DirectoryApp = {
  appId: "fireflies",
  name: "Fireflies",
  maker: "Fireflies.ai",
  url: "https://api.fireflies.ai/mcp",
  state: awaitingCheck,
  source: {
    urls: [
      "https://docs.fireflies.ai/getting-started/mcp-configuration",
      "https://docs.fireflies.ai/mcp-tools/overview",
    ],
    readOn,
  },
  category,
  summary: "Meeting transcripts and summaries",
  about: "Your agents can look up what was said in a meeting, and its action items.",
  thing: "A transcript",
  words: ["meetings", "notes", "transcripts", "calls", "minutes", "action items", "recordings"],
  topics: { read: "meetings, transcripts, channels and people" },
  tryAsking: ["“What did the customer ask for on Tuesday?”", "“List my action items this week.”"],
  links: ["app.fireflies.ai"],
};

export const meetingAndResearchApps: ReadonlyArray<DirectoryApp> = [granola, exa, fireflies];

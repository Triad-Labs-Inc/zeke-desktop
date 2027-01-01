import { awaitingCheck, type DirectoryApp } from "./directoryApp.ts";
import { paper } from "./paper.ts";

const readOn = "2026-12-31";
const category = "Plan and write";

const linear: DirectoryApp = {
  appId: "linear",
  name: "Linear",
  maker: "Linear",
  url: "https://mcp.linear.app/mcp",
  readOnlyUrl: "https://mcp.linear.app/mcp/readonly",
  state: awaitingCheck,
  source: { urls: ["https://linear.app/docs/mcp"], readOn },
  category,
  summary: "Find, create and update issues",
  about:
    "Your agents can look up the issue behind a piece of work, and write down what they find, without you copying it across.",
  thing: "An issue",
  words: ["issues", "bugs", "tickets", "tasks", "projects", "cycles", "roadmap", "backlog"],
  topics: {
    read: "issues, projects, documents, comments and more",
    write: "issues, comments, projects and documents",
    delete: "comments and attachments",
  },
  tryAsking: [
    "“Which open issues are about double charges?”",
    "“Write this up as an issue for the payments team.”",
  ],
  links: ["linear.app"],
  packages: { names: ["@linear/sdk"], says: "works with Linear" },
};

const notion: DirectoryApp = {
  appId: "notion",
  name: "Notion",
  maker: "Notion",
  url: "https://mcp.notion.com/mcp",
  state: awaitingCheck,
  source: { urls: ["https://developers.notion.com/guides/mcp/mcp-supported-tools"], readOn },
  category,
  summary: "Search, read and update pages",
  about: "Your agents can read the page a decision is written on, and keep it up to date.",
  thing: "A page",
  words: ["pages", "docs", "documents", "wiki", "notes", "databases", "knowledge base", "specs"],
  topics: { read: "pages, databases, files, comments and calendars", delete: "pages and more" },
  tryAsking: [
    "“Find the page where we agreed on refunds.”",
    "“Write a project update from these notes.”",
  ],
  links: ["notion.so", "app.notion.com"],
  packages: { names: ["@notionhq/client"], says: "works with Notion" },
};

const atlassian: DirectoryApp = {
  appId: "atlassian",
  name: "Atlassian",
  maker: "Atlassian",
  url: "https://mcp.atlassian.com/v2/mcp",
  state: awaitingCheck,
  source: {
    urls: ["https://support.atlassian.com/atlassian-rovo-mcp-server/docs/supported-tools/"],
    readOn,
  },
  category,
  summary: "Jira issues and Confluence pages",
  about: "Your agents can read the Jira issue and the Confluence page behind a piece of work.",
  thing: "An issue",
  words: ["jira", "confluence", "issues", "tickets", "bugs", "sprints", "wiki", "pages", "docs"],
  topics: { read: "issues, pages, people and teams" },
  tryAsking: [
    "“What is left in this sprint?”",
    "“Find the Confluence page about the launch, and sum it up.”",
  ],
  links: ["atlassian.net"],
};

const airtable: DirectoryApp = {
  appId: "airtable",
  name: "Airtable",
  maker: "Airtable",
  url: "https://mcp.airtable.com/mcp",
  state: awaitingCheck,
  source: { urls: ["https://support.airtable.com/docs/using-the-airtable-mcp-server"], readOn },
  category,
  summary: "Read and update your bases",
  about: "Your agents can look up records in your bases, and keep them up to date.",
  thing: "A record",
  words: ["bases", "tables", "records", "spreadsheets", "forms", "databases"],
  topics: { read: "workspaces, pages and records" },
  tryAsking: [
    "“Which customers have we not heard from this month?”",
    "“Add these five tasks to our project base.”",
  ],
  trademark:
    "Airtable and the Airtable trademark are registered trademarks of Formagrid Inc dba Airtable.",
  links: ["airtable.com"],
  packages: { names: ["airtable", "pyairtable"], says: "works with Airtable" },
};

const clickup: DirectoryApp = {
  appId: "clickup",
  name: "ClickUp",
  maker: "ClickUp",
  url: "https://mcp.clickup.com/mcp",
  state: awaitingCheck,
  source: { urls: ["https://developer.clickup.com/docs/mcp-tools"], readOn },
  category,
  summary: "Tasks, docs and time spent",
  about: "Your agents can read the task they work on, and note how far they got.",
  thing: "A task",
  words: ["tasks", "todos", "tickets", "lists", "docs", "time tracking", "timesheets", "reminders"],
  topics: { read: "tasks, comments, docs, chat and time", delete: "tasks and comments" },
  tryAsking: ["“What is due this week?”", "“Turn these notes into tasks.”"],
  trademark:
    "ClickUp is a trademark and service mark of Mango Technologies, Inc. DBA ClickUp, registered in the U.S. and in other countries.",
  links: ["app.clickup.com"],
};

const monday: DirectoryApp = {
  appId: "monday",
  name: "monday.com",
  maker: "monday.com",
  url: "https://mcp.monday.com/mcp",
  state: awaitingCheck,
  source: {
    urls: [
      "https://developer.monday.com/apps/docs/mondaycom-mcp-integration",
      "https://github.com/mondaycom/mcp/tree/master/packages/agent-toolkit/src/core/tools/platform-api-tools",
    ],
    readOn,
  },
  category,
  summary: "Boards, items and updates",
  about: "Your agents can read your boards, and keep their items up to date.",
  thing: "An item",
  words: ["boards", "items", "tasks", "projects", "workflows", "status"],
  topics: {
    read: "boards, items, docs and automations",
    write: "items, updates, boards and docs",
    delete: "items and their values, updates and columns",
  },
  tryAsking: ["“What is stuck on the launch board?”", "“Add these as items for next week.”"],
  links: ["monday.com"],
};

const miro: DirectoryApp = {
  appId: "miro",
  name: "Miro",
  maker: "Miro",
  url: "https://mcp.miro.com",
  state: awaitingCheck,
  source: { urls: ["https://developers.miro.com/docs/miro-mcp-tools"], readOn },
  category,
  summary: "Read and draw on your boards",
  about: "Your agents can read what a board says, and draw diagrams on it.",
  thing: "A board",
  words: ["boards", "whiteboards", "diagrams", "flowcharts", "sticky notes", "brainstorms"],
  topics: { read: "boards, spaces, comments and images", delete: "items and sections" },
  tryAsking: ["“Sum up the notes on this board.”", "“Draw how a payment flows through our code.”"],
  links: ["miro.com/app"],
};

const canva: DirectoryApp = {
  appId: "canva",
  name: "Canva",
  maker: "Canva",
  url: "https://mcp.canva.com/mcp",
  state: awaitingCheck,
  source: { urls: ["https://www.canva.dev/docs/mcp/tools/"], readOn },
  category,
  summary: "Find, edit and export designs",
  about: "Your agents can find a design, change its words, and export it.",
  thing: "A design",
  words: ["designs", "slides", "presentations", "posters", "social posts", "images", "graphics"],
  topics: { read: "designs and folders" },
  tryAsking: ["“Find our launch poster, and export it.”", "“Make a square version for social.”"],
  links: ["canva.com/design"],
};

const asana: DirectoryApp = {
  appId: "asana",
  name: "Asana",
  maker: "Asana",
  url: "https://mcp.asana.com/v2/mcp",
  state: { kind: "unsupported", reason: "no_registration" },
  source: { urls: ["https://developers.asana.com/docs/using-asanas-mcp-server"], readOn },
  category,
  summary: "Tasks, projects and goals",
  about: "Your agents can read the task they work on, and keep it up to date.",
  thing: "A task",
  words: ["tasks", "todos", "projects", "goals"],
  topics: {},
  tryAsking: [],
  links: ["app.asana.com"],
};

const figma: DirectoryApp = {
  appId: "figma",
  name: "Figma",
  maker: "Figma",
  url: "https://mcp.figma.com/mcp",
  state: { kind: "unsupported", reason: "only_approved_clients" },
  source: {
    urls: ["https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/"],
    readOn,
  },
  category,
  summary: "Read designs and their styles",
  about: "Your agents can read the exact sizes, colors and words of a design.",
  thing: "A design",
  words: ["designs", "mockups", "screens", "prototypes", "components"],
  topics: {},
  tryAsking: [],
  links: ["figma.com"],
};

export const planAndWriteApps: ReadonlyArray<DirectoryApp> = [
  linear,
  notion,
  atlassian,
  airtable,
  paper,
  clickup,
  monday,
  miro,
  canva,
  asana,
  figma,
];

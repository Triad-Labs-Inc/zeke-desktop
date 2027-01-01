import { awaitingCheck, type DirectoryApp } from "./directoryApp.ts";

const readOn = "2026-12-31";
const category = "Build and fix";

const sentry: DirectoryApp = {
  appId: "sentry",
  name: "Sentry",
  maker: "Sentry",
  url: "https://mcp.sentry.dev/mcp",
  state: awaitingCheck,
  source: {
    urls: [
      "https://docs.sentry.io/product/sentry-mcp/",
      "https://github.com/getsentry/sentry-mcp/tree/main/packages/mcp-core/src/tools/catalog",
    ],
    readOn,
  },
  category,
  summary: "Errors and what caused them",
  about: "Your agents can read the error behind a bug, and what led up to it.",
  thing: "An error",
  words: ["errors", "crashes", "exceptions", "bugs", "issues", "monitoring", "alerts", "traces"],
  topics: {
    read: "errors, logs, traces, replays and releases",
    delete: "dashboards, monitors, alerts and more",
  },
  tryAsking: [
    "“What is the most common error since the release?”",
    "“Find what causes this crash.”",
  ],
  links: ["sentry.io"],
  packages: {
    names: [
      "@sentry/angular",
      "@sentry/astro",
      "@sentry/aws-serverless",
      "@sentry/browser",
      "@sentry/bun",
      "@sentry/cloudflare",
      "@sentry/deno",
      "@sentry/electron",
      "@sentry/google-cloud-serverless",
      "@sentry/nestjs",
      "@sentry/nextjs",
      "@sentry/node",
      "@sentry/nuxt",
      "@sentry/react",
      "@sentry/react-native",
      "@sentry/remix",
      "@sentry/solid",
      "@sentry/svelte",
      "@sentry/sveltekit",
      "@sentry/vue",
      "sentry-sdk",
      "sentry-ruby",
      "sentry-rails",
      "sentry/sentry",
      "sentry/sentry-laravel",
      "github.com/getsentry/sentry-go",
    ],
    says: "sends its errors to Sentry",
  },
};

const vercel: DirectoryApp = {
  appId: "vercel",
  name: "Vercel",
  maker: "Vercel",
  url: "https://mcp.vercel.com",
  state: { kind: "unsupported", reason: "only_approved_clients" },
  source: { urls: ["https://vercel.com/docs/agent-resources/vercel-mcp"], readOn },
  category,
  summary: "Deployments and their logs",
  about: "Your agents can look up a deployment, and read why it failed.",
  thing: "A deployment",
  words: ["deploys", "hosting", "builds", "domains", "logs"],
  topics: {},
  tryAsking: [],
  trademark:
    "Vercel, the Vercel design, Next.js and related marks, designs and logos are trademarks or registered trademarks of Vercel, Inc. or its affiliates in the US and other countries.",
  links: ["vercel.com"],
};

const supabase: DirectoryApp = {
  appId: "supabase",
  name: "Supabase",
  maker: "Supabase",
  url: "https://mcp.supabase.com/mcp",
  readOnlyUrl: "https://mcp.supabase.com/mcp?read_only=true",
  state: awaitingCheck,
  source: { urls: ["https://supabase.com/docs/guides/ai-tools/mcp"], readOn },
  category,
  summary: "Tables, queries and functions",
  about: "Your agents can read your tables and logs, and try a change on a branch first.",
  thing: "A row",
  words: ["database", "postgres", "sql", "tables", "migrations", "edge functions", "auth"],
  topics: { read: "tables, logs, functions and projects", delete: "data, tables and branches" },
  tryAsking: ["“Which tables have no index they need?”", "“Why does this function fail?”"],
  links: ["supabase.com/dashboard"],
  packages: {
    names: ["@supabase/supabase-js", "@supabase/ssr", "supabase"],
    says: "works with Supabase",
  },
};

const posthog: DirectoryApp = {
  appId: "posthog",
  name: "PostHog",
  maker: "PostHog",
  // Without `split_writes` it has one tool for everything, so agents could not
  // look up a number without being allowed to delete.
  url: "https://mcp.posthog.com/mcp?split_writes=true",
  state: awaitingCheck,
  source: { urls: ["https://posthog.com/docs/model-context-protocol"], readOn },
  category,
  summary: "Product numbers and flags",
  about: "Your agents can look up how people use what you build, and which flags are on.",
  thing: "A report",
  words: [
    "analytics",
    "events",
    "funnels",
    "feature flags",
    "experiments",
    "metrics",
    "dashboards",
  ],
  topics: { read: "numbers, flags, experiments and errors", delete: "anything in PostHog" },
  tryAsking: ["“Where do people leave the checkout?”", "“Who has the new-checkout flag?”"],
  links: ["us.posthog.com", "eu.posthog.com", "app.posthog.com"],
  packages: {
    names: [
      "posthog-js",
      "posthog-node",
      "posthog-react-native",
      "posthog",
      "posthog-ruby",
      "posthog/posthog-php",
      "github.com/posthog/posthog-go",
    ],
    says: "counts what people do with PostHog",
  },
};

const cloudflare: DirectoryApp = {
  appId: "cloudflare",
  name: "Cloudflare",
  maker: "Cloudflare",
  url: "https://mcp.cloudflare.com/mcp",
  state: awaitingCheck,
  source: { urls: ["https://github.com/cloudflare/mcp"], readOn },
  category,
  summary: "Workers, domains and their settings",
  about: "Your agents can look up how your Workers and domains are set up.",
  thing: "A setting",
  words: ["workers", "dns", "domains", "hosting", "cdn", "r2", "queues", "deploys"],
  topics: { read: "Cloudflare’s documentation", delete: "anything in your account" },
  tryAsking: ["“Which Workers do we have?”", "“Check the DNS records of our domain.”"],
  links: ["dash.cloudflare.com"],
  packages: {
    names: ["wrangler", "@cloudflare/workers-types", "@cloudflare/vite-plugin"],
    says: "works with Cloudflare",
  },
};

const neon: DirectoryApp = {
  appId: "neon",
  name: "Neon",
  maker: "Neon",
  url: "https://mcp.neon.tech/mcp",
  readOnlyUrl: "https://mcp.neon.tech/mcp?readonly=true",
  state: awaitingCheck,
  source: {
    urls: [
      "https://neon.com/docs/ai/neon-mcp-server",
      "https://github.com/neondatabase/mcp-server-neon",
    ],
    readOn,
  },
  category,
  summary: "Databases, branches and queries",
  about: "Your agents can read your tables, and try a change on a branch first.",
  thing: "A row",
  words: ["database", "postgres", "sql", "tables", "migrations", "branches", "slow queries"],
  topics: { read: "projects, tables, queries and logs", delete: "data, branches and projects" },
  tryAsking: ["“Which queries are slow?”", "“Try this migration on a branch.”"],
  links: ["console.neon.tech"],
  packages: { names: ["@neondatabase/serverless"], says: "keeps its data in Neon" },
};

export const buildAndFixApps: ReadonlyArray<DirectoryApp> = [
  sentry,
  vercel,
  supabase,
  posthog,
  cloudflare,
  neon,
];

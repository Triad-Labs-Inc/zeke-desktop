import { awaitingCheck, type DirectoryApp } from "./directoryApp.ts";

const readOn = "2026-12-31";
const category = "Customers";

const stripe: DirectoryApp = {
  appId: "stripe",
  name: "Stripe",
  maker: "Stripe",
  url: "https://mcp.stripe.com",
  state: awaitingCheck,
  source: { urls: ["https://docs.stripe.com/mcp"], readOn },
  category,
  summary: "Payments, customers and refunds",
  about:
    "Your agents can look up a payment and the customer behind it, and tell you what happened.",
  thing: "A payment",
  words: ["payments", "refunds", "invoices", "subscriptions", "charges", "billing", "payouts"],
  topics: {
    read: "payments, customers, balances and Stripe’s documentation",
  },
  tryAsking: ["“Why did this customer’s payment fail?”", "“Which refunds did we make this week?”"],
  links: ["dashboard.stripe.com"],
  packages: {
    names: [
      "stripe",
      "@stripe/stripe-js",
      "@stripe/react-stripe-js",
      "@stripe/stripe-react-native",
      "stripe/stripe-php",
      "github.com/stripe/stripe-go",
    ],
    says: "takes its payments with Stripe",
  },
};

const intercom: DirectoryApp = {
  appId: "intercom",
  name: "Intercom",
  maker: "Intercom",
  // Workspaces hosted in the EU have mcp.eu.intercom.com; those in Australia have none.
  url: "https://mcp.intercom.com/mcp",
  state: awaitingCheck,
  source: { urls: ["https://developers.intercom.com/docs/guides/mcp"], readOn },
  category,
  summary: "Conversations and contacts",
  about: "Your agents can read what customers wrote, and who they are.",
  thing: "A conversation",
  // Customers ask for refunds there: board "Search by purpose" lists it for "refund".
  words: [
    "support",
    "help desk",
    "customers",
    "tickets",
    "inbox",
    "chats",
    "help articles",
    "complaints",
    "refund requests",
  ],
  topics: { read: "conversations, contacts, companies and help articles" },
  tryAsking: [
    "“What are customers saying about the new checkout?”",
    "“Draft a help article from these answers.”",
  ],
  trademark:
    "The Intercom name and logos are the trademarks or service marks of Intercom, Inc. or its affiliates in the U.S. and other countries.",
  links: ["app.intercom.com"],
  packages: {
    names: ["@intercom/messenger-js-sdk", "react-use-intercom", "intercom-client"],
    says: "talks to its customers with Intercom",
  },
};

const attio: DirectoryApp = {
  appId: "attio",
  name: "Attio",
  maker: "Attio",
  url: "https://mcp.attio.com/mcp",
  state: awaitingCheck,
  source: { urls: ["https://docs.attio.com/mcp/overview"], readOn },
  category,
  summary: "People, companies and deals",
  about: "Your agents can look up a person, a company or a deal, and keep them up to date.",
  thing: "A record",
  words: ["crm", "sales", "contacts", "customers", "leads", "pipeline", "accounts"],
  topics: {
    read: "records, lists, notes, emails, meetings and more",
    delete: "views, comments, tasks and merged records",
  },
  tryAsking: ["“Who do we know at this company?”", "“Which deals went quiet this month?”"],
  links: ["app.attio.com"],
};

const hubspot: DirectoryApp = {
  appId: "hubspot",
  name: "HubSpot",
  maker: "HubSpot",
  url: "https://mcp.hubspot.com",
  state: { kind: "unsupported", reason: "no_registration" },
  source: {
    urls: [
      "https://developers.hubspot.com/docs/apps/developer-platform/build-apps/integrate-with-the-remote-hubspot-mcp-server",
    ],
    readOn,
  },
  category,
  summary: "Contacts, deals and tickets",
  about: "Your agents can look up a contact, a deal or a ticket.",
  thing: "A contact",
  words: ["crm", "sales", "marketing", "customers", "leads", "support"],
  topics: {},
  tryAsking: [],
  links: ["app.hubspot.com"],
};

export const customerApps: ReadonlyArray<DirectoryApp> = [stripe, intercom, attio, hubspot];

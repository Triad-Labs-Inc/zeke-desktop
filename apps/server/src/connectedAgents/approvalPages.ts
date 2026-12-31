import type { WorkspaceForAgent } from "@zeke/db";
import { googleMark } from "../googleMark.ts";
import { escapeHtml, pageDocument, pageLogo } from "../pages.ts";
import { type AppIdentity, unverifiedAppName } from "./appIdentity.ts";
import { returnAddressKind } from "./returnAddresses.ts";

/**
 * The pages a person sees while an app connects: signing in, approving the
 * app, letting it do more, and what went wrong. Only their HTML; who may see
 * what is decided in `approvals.ts`, and the buttons work through
 * `approvalScript.ts`.
 *
 * An app chooses its own name and addresses, and people name workspaces:
 * everything that is not written here goes through `escapeHtml`.
 */

export const approvalScriptPath = "/connect/script.js";

/** The app as its page shows it. */
export interface AskingApp {
  readonly identity: AppIdentity;
  /** Where its known identity is published, such as `claude.ai`. */
  readonly knownHost?: string;
  /** The address this request sends the person back to. */
  readonly returnsTo: string;
}

/** The app inside a sentence. */
const inSentence = ({ identity }: AskingApp) =>
  identity.name === unverifiedAppName ? "this unverified app" : identity.name;

/** The app where a sentence has named it already. */
const again = ({ identity }: AskingApp) =>
  identity.name === unverifiedAppName ? "this app" : identity.name;

const page = (title: string, content: string) =>
  pageDocument({ title, scriptPath: approvalScriptPath, column: "approval", content });

const heading = (title: string, below = "") => `<header class="approval-header">
        ${pageLogo("tiny")}
        <div class="approval-title">
          <h1>${escapeHtml(title)}</h1>
          ${below}
        </div>
      </header>`;

const note = (text: string) => `<p class="note">${escapeHtml(text)}</p>`;

/** Whose Zeke the app would use: a browser can be signed in to another account than the app is. */
const signedInAs = (email: string) => note(`Signed in as ${email}`);

const returnPlace = (address: string) => {
  switch (returnAddressKind(address)) {
    case "computer":
      return "this computer";
    case "web":
      return new URL(address).hostname;
    default:
      return "an app on this device";
  }
};

const onlyIfStarted = "Only continue if you just started this yourself.";

/** Who is asking, and where the person is sent back to. */
const provenance = ({ identity, knownHost, returnsTo }: AskingApp) => {
  const { verified } = identity;
  if (verified.kind === "self-registered") {
    return `${note("Zeke can't confirm who this is. It will return to")}
          <p class="return-address">${escapeHtml(returnsTo)}</p>
          ${note(onlyIfStarted)}`;
  }
  const from =
    verified.kind === "known"
      ? `From ${knownHost ?? "its own site"}.`
      : `${verified.host} says this app is its own. Zeke hasn't checked it.`;
  return note(`${from} It will return to ${returnPlace(returnsTo)}. ${onlyIfStarted}`);
};

const noScript = "<noscript><p>This page needs JavaScript.</p></noscript>";

const radioMark = `<svg class="mark" viewBox="0 0 18 18" width="18" height="18" aria-hidden="true" focusable="false"><circle class="mark-edge" cx="9" cy="9" r="8.25" /><circle class="mark-dot" cx="9" cy="9" r="4.5" /></svg>`;
const checkMark = `<svg class="mark" viewBox="0 0 18 18" width="18" height="18" aria-hidden="true" focusable="false"><rect class="mark-edge mark-box" x="0.5" y="0.5" width="17" height="17" rx="4.5" /><path class="mark-check" d="m5 9.2 2.7 2.7L13 6.4" /></svg>`;

const option = (input: {
  readonly type: "radio" | "checkbox";
  readonly name: string;
  readonly value: string;
  readonly label: string;
  readonly note?: string;
  readonly on: boolean;
  readonly disabled?: boolean;
  readonly plain?: boolean;
}) => `<label class="option${input.plain === true ? " option-plain" : ""}">
            <input class="visually-hidden" type="${input.type}" name="${input.name}" value="${escapeHtml(input.value)}"${input.on ? " checked" : ""}${input.disabled === true ? " disabled" : ""} autocomplete="off" />
            ${input.type === "radio" ? radioMark : checkMark}
            <span><span class="option-label">${escapeHtml(input.label)}</span>${
              input.note === undefined
                ? ""
                : `<span class="visually-hidden">. </span><span class="note">${escapeHtml(input.note)}</span>`
            }</span>
          </label>`;

/** The buttons and what the script says; `kind` is what the first one asks the server for. */
const actions = (input: {
  readonly kind: "connect" | "more";
  readonly yes?: string;
  readonly no: string;
}) => `<div class="actions">
        ${input.yes === undefined ? "" : `<button id="yes" type="button" data-kind="${input.kind}">${input.yes}</button>`}
        <button id="no" type="button" class="secondary">${input.no}</button>
      </div>
      <p id="problem" class="problem" role="alert"></p>`;

/** What replaces the page once the app has its answer, in case the browser stays on it. */
const finished = (yes: string, no: string, app: AskingApp) =>
  `<p id="finished" class="finished" role="status" data-yes="${escapeHtml(`${yes} You can go back to ${again(app)}.`)}" data-no="${escapeHtml(`${no} You can go back to ${again(app)}.`)}"></p>`;

/** Signing in on the way to approving `app`; the addresses are this server's own paths. */
export const signInToConnectPage = (input: {
  readonly app: AskingApp;
  readonly continueTo: string;
  readonly comeBackTo: string;
  readonly failed: boolean;
}) => {
  const name = inSentence(input.app);
  return page(
    "Sign in to Zeke",
    `${heading(
      `Sign in to Zeke to connect ${name}`,
      input.app.identity.verified.kind === "self-registered"
        ? note("Zeke can't confirm who this app is. You choose what it can do next.")
        : note("You choose what it can do next."),
    )}
      ${noScript}
      <div class="actions">
        <button id="google" type="button" data-continue="${escapeHtml(input.continueTo)}" data-back="${escapeHtml(input.comeBackTo)}">
          ${googleMark}
          Continue with Google
        </button>
      </div>
      <p id="problem" class="problem" role="alert">${input.failed ? "Sign-in did not finish. Try again." : ""}</p>`,
  );
};

/** What the approval page starts with. */
export interface ApprovalView {
  readonly app: AskingApp;
  /** The email address of the account the answer is for. */
  readonly email: string;
  readonly workspaces: ReadonlyArray<WorkspaceForAgent>;
  /** What the page shows, sent back with the choice (`agentAccessSeen`). */
  readonly seen: string;
  /** The present settings, when the app is connected already. */
  readonly connected?: {
    readonly canSend: boolean;
    readonly canEdit: boolean;
    readonly allWorkspaces: boolean;
  };
}

export const approvePage = ({ app, email, workspaces, seen, connected }: ApprovalView) => {
  const title = `Let ${inSentence(app)} use Zeke as you?`;
  const open = workspaces.filter((workspace) => !workspace.turnedOff);
  // An admin's off and on takes a workspace out of a connection to all of
  // them, and only the person may put it back: never by just pressing Connect.
  const mustAllowAgain = (workspace: WorkspaceForAgent) =>
    connected?.allWorkspaces === true && !workspace.turnedOff && !workspace.allowed;
  const all = connected?.allWorkspaces === true && !workspaces.some(mustAllowAgain);
  const intro = `${signedInAs(email)}
          ${provenance(app)}${
            connected === undefined
              ? ""
              : `\n          ${note(
                  workspaces.some(mustAllowAgain)
                    ? "Connected already, but not in every workspace now."
                    : "Connected already. These are its settings now.",
                )}`
          }`;
  if (workspaces.length === 0) {
    return page(
      title,
      `${heading(title, intro)}
      <div data-form class="approval-form">
        <p>You are not in a workspace yet. Join or create one in Zeke, then connect ${escapeHtml(again(app))} again.</p>
        ${noScript}
        ${actions({ kind: "connect", no: "Cancel" })}
      </div>
      ${finished("", "Nothing was connected.", app)}`,
    );
  }
  return page(
    title,
    `${heading(title, intro)}
      <div data-form class="approval-form" data-seen="${escapeHtml(seen)}">
        <section class="choices choices-workspaces" role="group" aria-label="Workspaces">
          ${option({ type: "radio", name: "where", value: "picked", label: "Only these workspaces", on: !all })}
          <div class="picked" role="group" aria-label="Only these workspaces">
            ${workspaces
              .map((workspace) =>
                option({
                  type: "checkbox",
                  name: "workspace",
                  value: workspace.id,
                  label: workspace.name,
                  plain: true,
                  disabled: workspace.turnedOff,
                  ...(workspace.turnedOff
                    ? { note: "An admin turned off connected agents here." }
                    : mustAllowAgain(workspace)
                      ? {
                          note: "Agents were turned off and on again here. Tick it to allow it again.",
                        }
                      : {}),
                  on:
                    !workspace.turnedOff &&
                    (connected === undefined
                      ? open.length === 1 && workspaces.length === 1
                      : workspace.allowed),
                }),
              )
              .join("\n            ")}
          </div>
          ${option({ type: "radio", name: "where", value: "all", label: "All my workspaces", note: "Including any you join later.", on: all })}
        </section>
        <section class="choices" role="radiogroup" aria-labelledby="messages">
          <h2 id="messages">Messages</h2>
          ${option({ type: "radio", name: "messages", value: "read", label: "Read only", note: "In channels you can open. Not your DMs.", on: connected?.canSend !== true })}
          ${option({ type: "radio", name: "messages", value: "send", label: "Read and send", note: `Also sends as you, marked as sent by ${again(app)}.`, on: connected?.canSend === true })}
        </section>
        <section class="choices" role="group" aria-labelledby="spaces">
          <h2 id="spaces">Spaces and Personal</h2>
          ${option({ type: "checkbox", name: "edit", value: "edit", label: "Create and edit", note: "Changes show at once. You can undo them. If this is off, it can still read Spaces you can open and your Personal items.", on: connected?.canEdit !== false })}
          ${note("Change this later in Zeke: Settings › Connected agents.")}
        </section>
        ${noScript}
        ${actions({ kind: "connect", yes: "Connect", no: "Cancel" })}
      </div>
      ${finished("Connected.", "Nothing was changed.", app)}`,
  );
};

const listed = (names: ReadonlyArray<string>) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;

/** Where the connection works now, as the sentence that starts the ask for more. */
const reachSentence = (workspaces: ReadonlyArray<WorkspaceForAgent>, all: boolean) => {
  const reached = workspaces.filter((one) => one.allowed && !one.turnedOff).map((one) => one.name);
  if (!all) {
    return `In ${listed(reached)}, the ${reached.length === 1 ? "workspace" : "workspaces"} you picked.`;
  }
  const others = workspaces.filter((one) => !one.allowed || one.turnedOff).map((one) => one.name);
  return others.length === 0
    ? "In all your workspaces, including any you join later."
    : `In all your workspaces but ${listed(others)}, including any you join later.`;
};

/** A connected app asks to do more than it may. */
export const allowMorePage = (input: {
  readonly app: AskingApp;
  /** As in {@link ApprovalView}. */
  readonly email: string;
  readonly workspaces: ReadonlyArray<WorkspaceForAgent>;
  readonly all: boolean;
  /** As in {@link ApprovalView}. */
  readonly seen: string;
  readonly send: boolean;
  readonly edit: boolean;
}) => {
  const { app, send, edit } = input;
  const title = `Let ${inSentence(app)} ${[
    ...(send ? ["send messages"] : []),
    ...(edit ? ["edit Spaces and your Personal items"] : []),
  ].join(" and ")}?`;
  const sentences = [
    reachSentence(input.workspaces, input.all),
    ...(send ? [`As you, marked as sent by ${again(app)}.`] : []),
    ...(edit
      ? [
          `${send ? "Changes in Spaces and Personal" : "Changes"} show at once, and you can undo them. It can read both already.`,
        ]
      : []),
    "Its own settings decide when it asks you first.",
  ].join(" ");
  return page(
    title,
    `${heading(
      title,
      `${signedInAs(input.email)}
          ${note(sentences)}${app.identity.verified.kind === "known" ? "" : provenance(app)}`,
    )}
      <div data-form class="approval-form" data-seen="${escapeHtml(input.seen)}" data-send="${send}" data-edit="${edit}">
        ${noScript}
        ${actions({ kind: "more", yes: "Allow", no: "Not now" })}
      </div>
      ${finished("Allowed.", "Nothing was changed.", app)}`,
  );
};

const problems = {
  expired: {
    title: "This request has expired",
    text: "Go back to the app and connect it again.",
  },
  broken: {
    title: "This link does not work",
    text: "Go back to the app and connect it again. If it keeps happening, the app may not work with Zeke.",
  },
  signedOut: {
    title: "Sign in to continue",
    text: "You signed out, or signed in with another account, since this page opened.",
  },
  tooMany: { title: "Too many requests", text: "Wait a minute, then try again." },
  unavailable: { title: "Something went wrong", text: "Try again in a moment." },
} as const;

export type ApprovalProblem = keyof typeof problems;

/** One plain page for what went wrong, with a way on when there is one: a path of this server. */
export const problemPage = (problem: ApprovalProblem, goOnAt?: string) =>
  page(
    problems[problem].title,
    `${heading(problems[problem].title, note(problems[problem].text))}${
      goOnAt === undefined
        ? ""
        : `\n      <p><a class="text-link" href="${escapeHtml(goOnAt)}">Continue</a></p>`
    }`,
  );

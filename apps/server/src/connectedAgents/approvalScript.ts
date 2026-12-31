import { authBasePath } from "../Auth.ts";
import { agentsApprovePath } from "./agentAddresses.ts";

const scriptConfig = {
  approvePath: agentsApprovePath,
  socialSignInPath: `${authBasePath}/sign-in/social`,
};

/**
 * The browser half of `approvalPages.ts`, one script for all of them. Plain
 * JavaScript in a string, with no build step, like the other pages' scripts.
 *
 * It sends the page's own signed query with the person's choices, and goes
 * where the server answers. It decides nothing: the server checks it all.
 */
export const approvalScript = `"use strict";
(() => {
  const config = ${JSON.stringify(scriptConfig)};
  const element = (id) => document.getElementById(id);
  const yes = element("yes");
  const no = element("no");
  const google = element("google");
  const problem = element("problem");
  const form = document.querySelector("[data-form]");
  const inputs = (name) => [...document.querySelectorAll('input[name="' + name + '"]')];
  const isChosen = (name, value) =>
    inputs(name).some((input) => input.value === value && input.checked);

  // One answer at a time: every button waits until this one failed.
  let busy = false;
  const setBusy = (value) => {
    busy = value;
    for (const button of [yes, no, google]) {
      if (button !== null) button.disabled = value;
    }
  };
  const run = (action) => () => {
    if (busy) return;
    setBusy(true);
    problem.textContent = "";
    action().catch((error) => {
      problem.textContent =
        error instanceof Error && error.name === "Told"
          ? error.message
          : "Something went wrong. Try again.";
      setBusy(false);
    });
  };
  const tell = (message) => {
    const error = new Error(message);
    error.name = "Told";
    return error;
  };

  // The page's Referrer-Policy is no-referrer, under which a browser sends
  // "Origin: null" with a POST; the server checks the Origin.
  const post = (path, body) =>
    fetch(path, {
      method: "POST",
      credentials: "same-origin",
      referrerPolicy: "same-origin",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });

  const answer = async (choice) => {
    const request = window.location.search.slice(1);
    const response = await post(config.approvePath, { ...choice, request });
    const said = await response.json().catch(() => ({}));
    if (!response.ok || typeof said.url !== "string") {
      throw tell(
        typeof said.message === "string" ? said.message : "Something went wrong. Try again.",
      );
    }
    // An app's own link can leave this page open.
    const finished = element("finished");
    form.hidden = true;
    finished.textContent = finished.getAttribute(choice.kind === "cancel" ? "data-no" : "data-yes");
    window.location.assign(said.url);
  };

  const choose = async () => {
    if (yes.getAttribute("data-kind") === "more") {
      await answer({
        kind: "more",
        seen: form.getAttribute("data-seen"),
        send: form.getAttribute("data-send") === "true",
        edit: form.getAttribute("data-edit") === "true",
      });
      return;
    }
    const all = isChosen("where", "all");
    const picked = inputs("workspace").filter((input) => input.checked && !input.disabled);
    if (!all && picked.length === 0) {
      throw tell("Pick at least one workspace.");
    }
    await answer({
      kind: "connect",
      seen: form.getAttribute("data-seen"),
      workspaces: all ? "all" : picked.map((input) => input.value),
      send: isChosen("messages", "send"),
      edit: isChosen("edit", "edit"),
    });
  };

  const startGoogle = async () => {
    const response = await post(config.socialSignInPath, {
      provider: "google",
      callbackURL: google.getAttribute("data-continue"),
      errorCallbackURL: google.getAttribute("data-back"),
    });
    const said = response.ok ? await response.json() : {};
    if (typeof said.url !== "string") {
      throw tell("Google sign-in could not start. Try again.");
    }
    window.location.assign(said.url);
  };

  if (yes !== null) yes.addEventListener("click", run(choose));
  if (no !== null) no.addEventListener("click", run(() => answer({ kind: "cancel" })));
  if (google !== null) google.addEventListener("click", run(startGoogle));
  // Ticking a workspace means "only these".
  for (const input of inputs("workspace")) {
    input.addEventListener("change", () => {
      for (const where of inputs("where")) where.checked = where.value === "picked";
    });
  }
  // Back from the app or Google: the page as it was left is out of date.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) window.location.reload();
  });
})();
`;

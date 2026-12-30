import {
  appBuildQueryParameter,
  appLinkScheme,
  desktopBuildQueryParameter,
  desktopInviteCodeParameter,
  desktopInviteLinkPath,
  desktopLinkScheme,
  inviteCodeMaxLength,
  invitePreviewPath,
} from "@zeke/shared/Server";
import { deadInviteSentence } from "../inviteCodes.ts";

/**
 * Everything the script needs from the server, written into it as one JSON
 * value. Only the schemes in `appSchemes` can ever be opened: the script
 * picks one by name and never takes a scheme from the address.
 */
const scriptConfig = {
  appSchemes: appLinkScheme,
  fallbackScheme: desktopLinkScheme.installed,
  appBuildQueryParameter,
  desktopBuildQueryParameter,
  desktopInviteLinkPath,
  desktopInviteCodeParameter,
  inviteCodeMaxLength,
  invitePreviewPath,
  deadInviteSentence,
};

/**
 * The browser half of the invite page in `invitePage.ts`, served as its own
 * file so the page's Content-Security-Policy can forbid inline script. Plain
 * JavaScript in a string, with no build step and no imports, like the
 * sign-in page's script.
 *
 * The invite link is `/invite#<code>`. The script reads the code from the
 * fragment, which never reaches the server's logs, and sends it in a POST
 * body to the preview route. It then says what the invite is for and offers
 * to open the app at `<scheme>:/invite#code=<code>`, with the code
 * shown for pasting when the app does not open.
 *
 * A missing, unknown, expired, revoked or used-up code gets one message
 * that says nothing about which, or about any workspace. The workspace name
 * comes from the server and is written with `textContent` only.
 */
export const inviteScript = `"use strict";
(() => {
  const config = ${JSON.stringify(scriptConfig)};

  const query = new URLSearchParams(window.location.search);
  const element = (id) => document.getElementById(id);

  const status = element("status");
  const inviteSection = element("invite");
  const workspaceName = element("workspace-name");
  const rolePhrase = element("role-phrase");
  const openButton = element("open-app");
  const codeField = element("code");

  const show = (text) => {
    status.textContent = text;
  };

  const notValid = () => {
    inviteSection.hidden = true;
    show(config.deadInviteSentence);
  };

  // The role in plain words, for "as <phrase>". Only the three roles an
  // invite can give.
  const rolePhrases = { admin: "an admin", member: "a member", guest: "a guest" };

  // Only a known build's scheme, named by app_build, or else by the older
  // desktop_build. Anything else means the installed desktop app, as on the
  // sign-in page.
  const appScheme = () => {
    const build = query.has(config.appBuildQueryParameter)
      ? query.get(config.appBuildQueryParameter)
      : query.get(config.desktopBuildQueryParameter);
    return build !== null && Object.hasOwn(config.appSchemes, build)
      ? config.appSchemes[build]
      : config.fallbackScheme;
  };

  const appLink = (code) =>
    appScheme() +
    ":/" +
    config.desktopInviteLinkPath +
    "#" +
    config.desktopInviteCodeParameter +
    "=" +
    encodeURIComponent(code);

  const showInvite = (code, preview) => {
    const phrase = Object.hasOwn(rolePhrases, preview.role) ? rolePhrases[preview.role] : null;
    if (typeof preview.workspaceName !== "string" || phrase === null) {
      notValid();
      return;
    }
    workspaceName.textContent = preview.workspaceName;
    rolePhrase.textContent = phrase;
    codeField.value = code;
    show("");
    inviteSection.hidden = false;
    openButton.addEventListener("click", () => {
      window.location.assign(appLink(code));
    });
  };

  const loadInvite = async (code) => {
    show("Reading the invite…");
    const response = await fetch(config.invitePreviewPath, {
      method: "POST",
      credentials: "omit",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ code }),
    });
    if (response.status === 404 || response.status === 400) {
      notValid();
      return;
    }
    if (!response.ok) {
      show("Invites are not available right now. Try again later.");
      return;
    }
    showInvite(code, await response.json());
  };

  codeField.addEventListener("focus", () => codeField.select());

  const code = window.location.hash.slice(1).trim();
  if (code === "" || code.length > config.inviteCodeMaxLength) {
    notValid();
  } else {
    loadInvite(code).catch(() => {
      show("Something went wrong. Reload the page and try again.");
    });
  }
})();
`;

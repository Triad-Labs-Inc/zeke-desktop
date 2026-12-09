import * as WebBrowser from "expo-web-browser";
import type { OpenAuthSession } from "../lib/signIn.ts";

/**
 * Opens the sign-in page in an `ASWebAuthenticationSession`, which hands the
 * `<scheme>://auth/callback` link straight back to the app. Not ephemeral:
 * the session shares Safari's cookies, so a person already signed in to
 * Google picks an account instead of typing a password.
 */
export const openAuthSession: OpenAuthSession = async (url, redirectUrl) => {
  const result = await WebBrowser.openAuthSessionAsync(url, redirectUrl, {
    preferEphemeralSession: false,
  });
  return result.type === "success" ? { type: "returned", url: result.url } : { type: "closed" };
};

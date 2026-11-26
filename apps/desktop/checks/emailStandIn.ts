/**
 * THROWAWAY first-days check helper, not product code.
 *
 * Creates users through the server's TEMPORARY email-and-password stand-in
 * (`apps/server/src/checks/auth/CheckAuth.ts`), which exists only so a
 * machine without a browser can create real users and sessions. The product
 * signs in with Google only.
 */

export const standInPassword = "first-days-check-password";

/** A fresh, unique email address on the reserved `.test` domain. */
export const freshEmail = (label: string) =>
  `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;

/** Sign a new user up; returns the session token from `set-auth-token`. */
export const signUp = async (serverUrl: string, email: string, name: string) => {
  const response = await fetch(new URL("/api/auth/sign-up/email", serverUrl), {
    method: "POST",
    // Node's `fetch` sends `sec-fetch-mode`, so Better Auth's CSRF check on
    // sign-up and sign-in wants a trusted Origin: the server's own, as a page
    // served by the Worker would send.
    headers: { "content-type": "application/json", origin: new URL(serverUrl).origin },
    body: JSON.stringify({ email, name, password: standInPassword }),
  });
  const token = response.headers.get("set-auth-token");
  if (!response.ok || token === null) {
    throw new Error(
      `sign-up for ${email} failed: HTTP ${response.status} ${await response.text()}`,
    );
  }
  return token;
};

/** Shorten a token for logs, so no full token is ever printed. */
export const preview = (token: string) => `${token.slice(0, 6)}... (${token.length} chars)`;

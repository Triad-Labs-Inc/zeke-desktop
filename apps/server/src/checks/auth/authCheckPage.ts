/**
 * THROWAWAY first-days check, not product code.
 *
 * `GET /check/auth`: a bare page for finishing a real Google sign-in in a
 * browser against the local Worker. It calls Better Auth's own routes:
 * `POST /api/auth/sign-in/social` for the Google link, `GET
 * /api/auth/get-session` for "who am I", `POST /api/auth/sign-out`. The
 * session cookie is HttpOnly, so the page never sees a token.
 */
export const authCheckPage = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Auth check</title>
    <style>
      body { font: 16px/1.5 system-ui, sans-serif; max-width: 40rem; margin: 2rem auto; padding: 0 1rem; }
      button { font: inherit; margin: 0 0.5rem 0.5rem 0; }
      pre { background: #f4f4f4; padding: 1rem; overflow-x: auto; }
    </style>
  </head>
  <body>
    <h1>First-days auth check</h1>
    <p>Throwaway page. Signs in with Google through Better Auth on this Worker.</p>
    <button id="sign-in" type="button">Sign in with Google</button>
    <button id="who-am-i" type="button">Who am I</button>
    <button id="sign-out" type="button">Sign out</button>
    <pre id="result">Loading...</pre>
    <script type="module">
      const result = document.getElementById("result");
      const show = (value) => {
        result.textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2);
      };

      async function whoAmI() {
        const response = await fetch("/api/auth/get-session");
        const session = await response.json();
        if (session === null) {
          show("Not signed in.");
          return;
        }
        show({
          signedInAs: session.user.email,
          name: session.user.name,
          userId: session.user.id,
          sessionExpiresAt: session.session.expiresAt,
          ipAddress: session.session.ipAddress,
        });
      }

      async function signIn() {
        const response = await fetch("/api/auth/sign-in/social", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "google", callbackURL: "/check/auth" }),
        });
        const body = await response.json();
        if (!response.ok || typeof body.url !== "string") {
          show({ error: "Could not start Google sign-in", status: response.status, body });
          return;
        }
        show("Redirecting to Google...");
        window.location.assign(body.url);
      }

      async function signOut() {
        const response = await fetch("/api/auth/sign-out", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        show(response.ok ? "Signed out." : { error: "Sign-out failed", status: response.status });
      }

      const run = (action) => () => action().catch((error) => show(String(error)));
      document.getElementById("sign-in").addEventListener("click", run(signIn));
      document.getElementById("who-am-i").addEventListener("click", run(whoAmI));
      document.getElementById("sign-out").addEventListener("click", run(signOut));
      run(whoAmI)();
    </script>
  </body>
</html>
`;

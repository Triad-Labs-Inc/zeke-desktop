/**
 * The stylesheet of the sign-in, invite and download pages, served as its own
 * file (`pageStylePath` in `pages.ts`) so the pages' Content-Security-Policy
 * can forbid inline styles. The colours exist here and in the desktop app
 * only.
 *
 * The colours are the desktop window's, copied from
 * `apps/desktop/src/renderer/theme.css` (light `:root` and `.dark` values).
 * The server does not import from the desktop app, so update both together.
 * The pages follow the system appearance.
 */
export const pageStyles = `:root {
  color-scheme: light dark;
  --background: #ffffff;
  --foreground: #37352f;
  --card: #ffffff;
  --muted-foreground: #72716e;
  --primary: #37352f;
  --primary-foreground: #ffffff;
  --secondary: #f1f1ef;
  --secondary-foreground: #37352f;
  --border: #e9e9e7;
  --ring: #787774;
  --radius: 10px;
  --shadow-md: 0px 6px 20px #37352f14;
}

@media (prefers-color-scheme: dark) {
  :root {
    --background: #191816;
    --foreground: #f2f1ef;
    --card: #191816;
    --muted-foreground: #a39f9a;
    --primary: #f2f1ef;
    --primary-foreground: #191816;
    --secondary: #2a2927;
    --secondary-foreground: #f2f1ef;
    --border: #2e2c2a;
    --ring: #a39f9a;
    --shadow-md: 0px 6px 20px #00000066;
  }
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 1.5rem;
  background: var(--background);
  color: var(--foreground);
  font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}

main {
  width: 100%;
  max-width: 24rem;
  padding: 2rem;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow-md);
}

h1 {
  margin: 0 0 1rem;
  font-size: 1.25rem;
  font-weight: 600;
}

h2 {
  margin: 1.5rem 0 0.5rem;
  font-size: 1rem;
  font-weight: 600;
}

p {
  margin: 0 0 1rem;
}

.muted,
#status {
  color: var(--muted-foreground);
}

#status:empty {
  display: none;
}

button {
  width: 100%;
  padding: 0.625rem 1rem;
  font: inherit;
  font-weight: 500;
  color: var(--primary-foreground);
  background: var(--primary);
  border: 1px solid var(--primary);
  border-radius: calc(var(--radius) - 2px);
  cursor: pointer;
}

button.secondary {
  color: var(--secondary-foreground);
  background: var(--secondary);
  border-color: var(--border);
}

button:disabled {
  opacity: 0.6;
  cursor: default;
}

a.download {
  display: block;
  margin-bottom: 0.75rem;
  padding: 0.625rem 1rem;
  font-weight: 500;
  text-align: center;
  text-decoration: none;
  color: var(--secondary-foreground);
  background: var(--secondary);
  border: 1px solid var(--border);
  border-radius: calc(var(--radius) - 2px);
}

a.download.suggested {
  color: var(--primary-foreground);
  background: var(--primary);
  border-color: var(--primary);
}

.suggested-note {
  font-weight: 400;
}

button:focus-visible,
input:focus-visible,
a.download:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}

label {
  display: block;
  margin-bottom: 0.25rem;
  font-weight: 500;
}

input {
  width: 100%;
  padding: 0.5rem;
  font: 13px/1.4 ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  color: var(--foreground);
  background: var(--secondary);
  border: 1px solid var(--border);
  border-radius: calc(var(--radius) - 4px);
}

.identity {
  overflow-wrap: anywhere;
}

[hidden] {
  display: none !important;
}
`;

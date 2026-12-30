import { signInPagePath } from "@zeke/shared/Server";

/**
 * The theme script of the sign-in, invite and download pages: the System,
 * Light and Dark picker. Plain JavaScript in a string, with no build step,
 * like the pages' own scripts, and served as its own file so the pages'
 * Content-Security-Policy can forbid inline script.
 *
 * The pages load it as a classic script (no `defer`, no `type="module"`)
 * before their stylesheet, so it runs before the first paint: a remembered
 * Dark never shows a light frame first. System needs no script at all: with
 * no `data-theme` on `<html>`, the stylesheet's `prefers-color-scheme` rule
 * follows the operating system, live.
 *
 * The choice is remembered in `localStorage`, which the script reads inside
 * `try`, since a browser can refuse storage. Only `light` and `dark` are
 * ever applied; anything else counts as System.
 */
export const pageThemePath = `${signInPagePath}/theme.js`;

/** The `localStorage` key that holds the choice: `light`, `dark`, or nothing for System. */
export const pageThemeStorageKey = "zeke-theme";

export const pageThemeScript = `"use strict";
(() => {
  const storageKey = ${JSON.stringify(pageThemeStorageKey)};
  const root = document.documentElement;

  // "light", "dark" or "system": the only three values that are ever used.
  const knownChoice = (value) => (value === "light" || value === "dark" ? value : "system");

  const readChoice = () => {
    try {
      return knownChoice(window.localStorage.getItem(storageKey));
    } catch {
      return "system";
    }
  };

  const apply = (choice) => {
    if (choice === "system") {
      root.removeAttribute("data-theme");
    } else {
      root.setAttribute("data-theme", choice);
    }
  };

  // A choice that cannot be stored still holds for this page.
  const remember = (choice) => {
    try {
      if (choice === "system") {
        window.localStorage.removeItem(storageKey);
      } else {
        window.localStorage.setItem(storageKey, choice);
      }
    } catch {}
  };

  apply(readChoice());

  // The picker is in the HTML, hidden, so a page without this script never
  // shows a picker that does nothing.
  const setUpPicker = () => {
    const picker = document.getElementById("theme-picker");
    if (picker === null) return;
    const current = readChoice();
    for (const input of picker.querySelectorAll('input[name="theme"]')) {
      input.checked = input.value === current;
      input.addEventListener("change", () => {
        if (!input.checked) return;
        const choice = knownChoice(input.value);
        apply(choice);
        remember(choice);
      });
    }
    picker.hidden = false;
  };

  // Set up once the HTML is parsed. Not on DOMContentLoaded: the sign-in
  // page's script opens the app's link before that event, and a browser
  // that hands the link to the app stops loading the page, so the event
  // never comes. The ready state still changes.
  if (document.readyState === "loading") {
    const whenParsed = () => {
      if (document.readyState === "loading") return;
      document.removeEventListener("readystatechange", whenParsed);
      setUpPicker();
    };
    document.addEventListener("readystatechange", whenParsed);
  } else {
    setUpPicker();
  }
})();
`;

import { assert, describe, it } from "@effect/vitest";
import vm from "node:vm";
import { pageThemeScript, pageThemeStorageKey } from "../src/pageTheme.ts";

/**
 * The pages' theme script, run in a bare JavaScript context with just enough
 * of a browser faked around it: `<html>`'s attributes, `localStorage`, and
 * the picker's three radio buttons.
 */

class FakeRadio {
  checked = false;
  readonly listeners: Array<() => void> = [];
  constructor(readonly value: string) {}
  addEventListener(type: string, listener: () => void) {
    if (type === "change") this.listeners.push(listener);
  }
  /** What a person's click does: check this one, uncheck the others, fire `change`. */
  choose(all: ReadonlyArray<FakeRadio>) {
    for (const radio of all) radio.checked = radio === this;
    for (const listener of this.listeners) listener();
  }
}

interface ThemeRun {
  readonly theme: () => string | undefined;
  /** The theme, and whether the picker was hidden, while the HTML was still being parsed. */
  readonly beforeParsed: { readonly theme: string | undefined; readonly pickerHidden: boolean };
  readonly stored: Map<string, string>;
  readonly radios: ReadonlyArray<FakeRadio>;
  readonly picker: { hidden: boolean };
}

const refuse = () => {
  throw new Error("Storage is not allowed");
};

/**
 * Runs the script as the page loads it, in `<head>` while the HTML is still
 * being parsed, then finishes parsing, with `stored` in storage, or a
 * storage that throws. No DOMContentLoaded is ever sent, as when the sign-in
 * page hands its link to the app.
 */
const runThemeScript = (stored: Record<string, string> | "throws"): ThemeRun => {
  const attributes = new Map<string, string>();
  const storage = new Map(stored === "throws" ? [] : Object.entries(stored));
  const radios = ["system", "light", "dark"].map((value) => new FakeRadio(value));
  const picker = {
    hidden: true,
    querySelectorAll: (selector: string) => (selector === 'input[name="theme"]' ? radios : []),
  };
  const localStorage =
    stored === "throws"
      ? { getItem: refuse, setItem: refuse, removeItem: refuse }
      : {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => storage.set(key, value),
          removeItem: (key: string) => storage.delete(key),
        };
  const readyStateListeners = new Set<() => void>();
  const document = {
    readyState: "loading",
    documentElement: {
      setAttribute: (name: string, value: string) => attributes.set(name, value),
      removeAttribute: (name: string) => attributes.delete(name),
    },
    getElementById: (id: string) => (id === "theme-picker" ? picker : null),
    addEventListener: (type: string, listener: () => void) => {
      if (type === "readystatechange") readyStateListeners.add(listener);
    },
    removeEventListener: (type: string, listener: () => void) => {
      if (type === "readystatechange") readyStateListeners.delete(listener);
    },
  };
  vm.runInNewContext(pageThemeScript, { window: { localStorage }, document });
  const beforeParsed = { theme: attributes.get("data-theme"), pickerHidden: picker.hidden };
  for (const readyState of ["interactive", "complete"]) {
    document.readyState = readyState;
    for (const listener of readyStateListeners) listener();
  }
  return {
    theme: () => attributes.get("data-theme"),
    beforeParsed,
    stored: storage,
    radios,
    picker,
  };
};

const checkedValue = (run: ThemeRun) => run.radios.find((radio) => radio.checked)?.value;

describe("the pages' theme script", () => {
  it("applies a remembered Light or Dark at once, and checks it in the picker once parsed", () => {
    for (const choice of ["light", "dark"]) {
      const run = runThemeScript({ [pageThemeStorageKey]: choice });
      // Applied before the body exists, so the first paint is already right.
      assert.strictEqual(run.beforeParsed.theme, choice);
      assert.isTrue(run.beforeParsed.pickerHidden);
      assert.strictEqual(run.theme(), choice);
      assert.strictEqual(checkedValue(run), choice);
      assert.isFalse(run.picker.hidden);
    }
  });

  it("follows the system when nothing, or anything else, is stored", () => {
    for (const stored of [{}, { [pageThemeStorageKey]: "sepia" }, { [pageThemeStorageKey]: "" }]) {
      const run = runThemeScript(stored);
      assert.isUndefined(run.theme());
      assert.strictEqual(checkedValue(run), "system");
    }
  });

  it("follows the system, and still offers the picker, when storage throws", () => {
    const run = runThemeScript("throws");
    assert.isUndefined(run.theme());
    assert.strictEqual(checkedValue(run), "system");
    assert.isFalse(run.picker.hidden);

    // A choice that cannot be stored still applies to the page.
    const dark = run.radios.find((radio) => radio.value === "dark");
    dark?.choose(run.radios);
    assert.strictEqual(run.theme(), "dark");
  });

  it("remembers Light or Dark, and forgets the key for System", () => {
    const run = runThemeScript({});
    const radio = (value: string) => run.radios.find((each) => each.value === value);

    radio("dark")?.choose(run.radios);
    assert.strictEqual(run.theme(), "dark");
    assert.strictEqual(run.stored.get(pageThemeStorageKey), "dark");

    radio("light")?.choose(run.radios);
    assert.strictEqual(run.theme(), "light");
    assert.strictEqual(run.stored.get(pageThemeStorageKey), "light");

    radio("system")?.choose(run.radios);
    assert.isUndefined(run.theme());
    assert.isFalse(run.stored.has(pageThemeStorageKey));
  });

  it("never applies a value the picker did not offer", () => {
    const run = runThemeScript({});
    const odd = run.radios[1];
    if (odd === undefined) throw new Error("no radio");
    Object.assign(odd, { value: "blue" });
    odd.choose(run.radios);
    assert.isUndefined(run.theme());
    assert.isFalse(run.stored.has(pageThemeStorageKey));
  });
});

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { CannotPack, pack, publicAddress, Refused, secretFiles } from "../src/pack.ts";
import { git, makeCheckout } from "./world.ts";

test("the patch turns the public commit into the worktree as it is", () => {
  const root = makeCheckout();
  writeFileSync(path.join(root, "kept.txt"), "three\n");
  writeFileSync(path.join(root, "new.bin"), Buffer.from([0, 1, 2, 255]));
  rmSync(path.join(root, "removed.txt"));
  mkdirSync(path.join(root, "ignored"));
  writeFileSync(path.join(root, "ignored", "private.txt"), "private\n");
  git(root, "config", "diff.noprefix", "true");
  const before = git(root, "status", "--porcelain");

  const packed = pack(path.join(root, "inner"));

  expect(git(root, "status", "--porcelain")).toBe(before);
  expect(packed.folder).toBe("inner/");
  expect(packed.repository).toBe("https://github.com/example/zeke");
  expect(packed.base).toBe(git(root, "rev-parse", "origin/main"));
  expect(packed.title).toContain("uncommitted");
  expect(packed.patch.toString()).not.toContain("private");
  const copy = `${root}-copy`;
  git(root, "worktree", "add", "-q", "--detach", copy, packed.base);
  writeFileSync(path.join(root, "ignored", "change.patch"), packed.patch);
  git(copy, "apply", "--index", path.join(root, "ignored", "change.patch"));
  git(root, "add", "-A");
  expect(git(copy, "write-tree")).toBe(git(root, "write-tree"));
});

test("a new file that looks like a secret stops everything", () => {
  const root = makeCheckout();
  writeFileSync(path.join(root, "signing.p12"), "x");
  expect(() => pack(root)).toThrow(Refused);
  expect(() => pack(root)).toThrow("signing.p12");
  expect(
    secretFiles(["a/.env", ".env.local", ".env.example", "src/key.ts", "google-credentials.json"]),
  ).toEqual(["a/.env", ".env.local", "google-credentials.json"]);
});

test("a checkout without a public commit cannot be sent", () => {
  const root = makeCheckout();
  git(root, "update-ref", "-d", "refs/remotes/origin/main");
  expect(() => pack(root)).toThrow(CannotPack);
});

test("an address never carries a token along", () => {
  expect(publicAddress("https://user:secret@github.com/example/zeke.git")).toBe(
    "https://github.com/example/zeke",
  );
  expect(publicAddress("https://example.com/zeke.git")).toBeNull();
});

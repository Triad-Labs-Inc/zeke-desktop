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

  const packed = pack(root);

  expect(git(root, "status", "--porcelain")).toBe(before);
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

test("a new file that looks like a secret stops everything, committed or not", () => {
  const root = makeCheckout();
  writeFileSync(path.join(root, "signing.p12"), "x");
  expect(() => pack(root)).toThrow(Refused);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "oops");
  expect(() => pack(root)).toThrow("signing.p12");
  // Following a local branch, as a stacked branch can, does not make it public.
  git(root, "checkout", "-q", "--track", "-b", "child", "main");
  expect(() => pack(root)).toThrow("signing.p12");
  git(root, "checkout", "-q", "main");
  // Once it is on GitHub, it is no secret any more.
  git(root, "update-ref", "refs/remotes/origin/work", "HEAD");
  git(root, "config", "branch.main.remote", "origin");
  git(root, "config", "branch.main.merge", "refs/heads/work");
  expect(pack(root).title).not.toContain("uncommitted");
  // But only as it is there.
  writeFileSync(path.join(root, "signing.p12"), "the real one");
  expect(() => pack(root)).toThrow("signing.p12");
});

test("a placeholder from main that now holds a secret stops everything", () => {
  const root = makeCheckout();
  writeFileSync(path.join(root, "secrets.json"), "{}");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "placeholder");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  expect(pack(root).title).not.toContain("uncommitted");
  writeFileSync(path.join(root, "secrets.json"), '{"token":"real"}');
  expect(() => pack(root)).toThrow("secrets.json");
});

test("names that say secret, and names that only look like it", () => {
  const secret =
    "a/.env .env.local prod.env .envrc .dev.vars.production secrets.json .git-credentials .aws/credentials google-credentials.json AuthKey_1.p8".split(
      " ",
    );
  const fine = [".env.example", "src/key.ts", "src/credentials.ts", "test/secrets.test.ts"];
  expect(secretFiles([...secret, ...fine])).toEqual(secret);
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

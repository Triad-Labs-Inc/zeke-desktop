/**
 * The release workflow's first job: refuses a tag that must not be
 * released, before any secret is in reach. It runs on GitHub's Linux
 * runner, with no environment, from the repository root:
 *
 *   node apps/desktop/scripts/release-check.ts
 *
 * It reads the tag and its commit from GitHub's `GITHUB_REF_TYPE`,
 * `GITHUB_REF_NAME` and `GITHUB_SHA`, needs the full history with
 * `origin/main`, and refuses, each with a sentence:
 *
 * - a tag that is not `v` + `version` in apps/desktop/package.json, or a
 *   version that is not plain `X.Y.Z`;
 * - a commit that is not on `main`;
 * - a version that is not higher than the one the public feed names;
 * - a version any of whose files is already published: a published file
 *   stays in the bucket for ever, a withdrawn version's too, so a version
 *   number is never used twice.
 *
 * Anything it cannot check (a network failure, an unexpected answer, a
 * feed it cannot read) fails the job as well. The rules are in
 * `release-rules.ts`.
 */
import { spawnSync } from "node:child_process";
import packageJson from "../package.json" with { type: "json" };
import {
  checkHigherThanPublished,
  publicFeedUrl,
  publicUrlOf,
  readFeed,
  ReleaseRefused,
  releaseFileNames,
  versionOfTag,
} from "./release-rules.ts";

/** How long one request to the public server may take. */
const requestTimeoutMs = 30_000;

const requiredEnv = (name: string) => {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new ReleaseRefused(`${name} is not set; this check runs in GitHub Actions.`);
  }
  return value;
};

/** A request to the public server; a redirect is refused, as the server sends none. */
const request = async (url: string, method: "GET" | "HEAD") => {
  try {
    return await fetch(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch (error) {
    throw new ReleaseRefused(
      `Could not reach ${url} (${String(error)}), so the release cannot be checked.`,
    );
  }
};

const checkCommitIsOnMain = (commit: string) => {
  const result = spawnSync("git", ["merge-base", "--is-ancestor", commit, "origin/main"]);
  // `--is-ancestor` exits 0 for yes, 1 for no, and anything else for an error.
  if (result.status === 1) {
    throw new ReleaseRefused(`The tagged commit ${commit} is not on main. Tag a commit of main.`);
  }
  if (result.status !== 0) {
    throw new ReleaseRefused(
      `Could not ask git whether ${commit} is on main (${result.stderr.toString().trim()}).`,
    );
  }
};

/** The version the public feed names, or `undefined` when nothing is published yet. */
const publishedVersion = async (): Promise<string | undefined> => {
  const response = await request(publicFeedUrl, "GET");
  if (response.status === 404) {
    return undefined;
  }
  if (response.status !== 200) {
    throw new ReleaseRefused(
      `${publicFeedUrl} answered ${response.status}, so the published version is unknown.`,
    );
  }
  return readFeed(await response.text(), publicFeedUrl).version;
};

const checkNothingPublishedFor = async (version: string) => {
  for (const name of releaseFileNames(version)) {
    const url = publicUrlOf(name);
    const response = await request(url, "HEAD");
    if (response.status === 200) {
      throw new ReleaseRefused(
        `${url} already exists: version ${version} was published or partly published before, and its files can never be replaced. Raise the version in apps/desktop/package.json.`,
      );
    }
    if (response.status !== 404) {
      throw new ReleaseRefused(
        `${url} answered ${response.status}, so the release cannot be checked.`,
      );
    }
  }
};

const check = async () => {
  if (requiredEnv("GITHUB_REF_TYPE") !== "tag") {
    throw new ReleaseRefused("A release runs only for a tag.");
  }
  const version = versionOfTag(requiredEnv("GITHUB_REF_NAME"), packageJson.version);
  console.log(`ok: the tag releases version ${version}`);
  const commit = requiredEnv("GITHUB_SHA");
  checkCommitIsOnMain(commit);
  console.log(`ok: ${commit} is on main`);
  const published = await publishedVersion();
  checkHigherThanPublished(version, published);
  console.log(`ok: ${version} is higher than the published version (${published ?? "none yet"})`);
  await checkNothingPublishedFor(version);
  console.log(`ok: no file of ${version} is published`);
};

try {
  await check();
} catch (error) {
  if (!(error instanceof ReleaseRefused)) throw error;
  console.error(`::error::${error.message}`);
  process.exit(1);
}

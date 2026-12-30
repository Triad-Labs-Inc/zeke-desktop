import { isReleaseVersion } from "@zeke/shared/Server";

/** The feed's top-level `version:` line, its value optionally quoted. */
const feedVersionLine = /^version: *(["']?)([^"'\s]+)\1 *$/m;

/**
 * The version a feed names on its top-level `version:` line, or `undefined`
 * when it names none, or one that is not a release version. The feed is
 * electron-builder's YAML, but this one line is all the page needs, so it is
 * read without a YAML parser.
 */
export const versionOfFeed = (feedText: string): string | undefined => {
  const version = feedVersionLine.exec(feedText)?.[2];
  return version !== undefined && isReleaseVersion(version) ? version : undefined;
};

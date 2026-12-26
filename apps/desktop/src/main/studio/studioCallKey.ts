import { canonicalJsonStringify } from "@zeke/shared";
import { createHash } from "node:crypto";

/**
 * What tells an agent's repeated call: the same run sending the same tool the
 * same arguments, as it does when an answer never reached it.
 */
export const callKeyOf = (
  runId: string,
  tool: string,
  args: Readonly<Record<string, unknown>>,
): string =>
  createHash("sha256")
    .update(canonicalJsonStringify([runId, tool, args]))
    .digest("hex");

/** The id of what a call makes, as a uuid because its link and its folders need one. */
export const uuidOfCall = (callKey: string): string =>
  callKey
    .slice(0, 32)
    .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/u, "$1-$2-4$3-8$4-$5")
    .toLowerCase();

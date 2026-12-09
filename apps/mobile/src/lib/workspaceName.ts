import { workspaceNameMaxLength } from "@zeke/shared/workspaceNames";

/**
 * The characters a workspace name may hold: `allowedNamePattern` in
 * `@zeke/shared`'s `Workspaces.ts`, which the server decodes every name
 * with. Copied, since that module brings Effect; `test/wire.test.ts`
 * checks both agree.
 */
const allowedNamePattern =
  /^(?=.*[\p{L}\p{N}\p{P}\p{S}])[^\p{Cc}\p{Zl}\p{Zp}\p{Cs}\u202A-\u202E\u2066-\u2069]*$/u;

/**
 * What is wrong with `name` as a workspace name, in a calm sentence, or
 * `undefined` when the server will take it. Spaces around it do not count.
 */
export const workspaceNameProblem = (name: string): string | undefined => {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return "Give the workspace a name.";
  }
  if (trimmed.length > workspaceNameMaxLength) {
    return `Keep the name to ${workspaceNameMaxLength} characters or fewer.`;
  }
  if (!allowedNamePattern.test(trimmed)) {
    return "Use letters, numbers or punctuation in the name.";
  }
  return undefined;
};

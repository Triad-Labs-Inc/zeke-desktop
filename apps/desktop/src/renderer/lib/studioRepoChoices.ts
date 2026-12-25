import type { StudioProject, StudioProjectCodebase } from "@zeke/shared";
import { isManagedStudioCodebaseOrigin } from "@zeke/shared/studioState";
import { studioCodebasesIn, studioPersonalCodebases } from "./studioProjects.ts";

/** What the person can pick when a thread asks which repo its work is for. Main checks the pick again. */
export interface StudioRepoChoice {
  readonly codebase: StudioProjectCodebase;
  /** What tells it apart, on the right of its name. */
  readonly detail: string;
}

export interface StudioRepoChoices {
  readonly linked: ReadonlyArray<StudioRepoChoice>;
  /** Linked only to other projects: picking one opens the drawer that links it here too. */
  readonly elsewhere: ReadonlyArray<StudioRepoChoice>;
}

/** The last two parts of a path, "work/launch-site", for repos that share a name. */
const shortPath = (rootPath: string): string => rootPath.split(/[\\/]/u).slice(-2).join("/");

const plainDetail = ({ isGitRepo, defaultBranch }: StudioProjectCodebase): string =>
  isGitRepo ? (defaultBranch ?? "Git") : "Folder";

export const studioRepoChoices = (
  codebases: ReadonlyArray<StudioProjectCodebase>,
  projects: ReadonlyArray<Pick<StudioProject, "projectId" | "name">>,
  /** The thread's project, or `null` for Personal. */
  projectId: string | null,
): StudioRepoChoices => {
  const linked =
    projectId === null
      ? studioPersonalCodebases(codebases)
      : studioCodebasesIn(codebases, projectId);
  const seen = new Set(linked.map(({ rootPath }) => rootPath));
  const elsewhere: Array<StudioRepoChoice> = [];
  for (const codebase of codebases) {
    if (isManagedStudioCodebaseOrigin(codebase.origin) || seen.has(codebase.rootPath)) continue;
    seen.add(codebase.rootPath);
    const project = projects.find((entry) => entry.projectId === codebase.projectId);
    elsewhere.push({ codebase, detail: `In ${project?.name ?? "Personal"}` });
  }
  return {
    linked: linked.map((codebase) => ({
      codebase,
      detail: linked.some(
        (other) => other !== codebase && other.name.toLowerCase() === codebase.name.toLowerCase(),
      )
        ? shortPath(codebase.rootPath)
        : plainDetail(codebase),
    })),
    elsewhere,
  };
};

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

const pathParts = (rootPath: string): ReadonlyArray<string> => rootPath.split(/[\\/]/u);
const endOf = (path: ReadonlyArray<string>, length: number): string =>
  path.slice(-length).join("/");

/** The end of a path, "work/launch-site", as long as it takes to be no other's. */
const shortPath = (rootPath: string, others: ReadonlyArray<string>): string => {
  const parts = pathParts(rootPath);
  let length = 2;
  while (
    length < parts.length &&
    others.some((other) => endOf(pathParts(other), length) === endOf(parts, length))
  ) {
    length += 1;
  }
  return endOf(parts, length);
};

/** The other choices that would look the same: by name alone, or beside the same words too. */
const lookAlikes = (
  choice: StudioRepoChoice,
  choices: ReadonlyArray<StudioRepoChoice>,
  detail?: string,
): ReadonlyArray<string> =>
  choices
    .filter(
      (other) =>
        other !== choice &&
        other.codebase.name.toLowerCase() === choice.codebase.name.toLowerCase() &&
        (detail === undefined || other.detail === detail),
    )
    .map(({ codebase }) => codebase.rootPath);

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
  const here = linked.map((codebase) => ({ codebase, detail: plainDetail(codebase) }));
  return {
    linked: here.map((choice) => {
      const others = lookAlikes(choice, here);
      return others.length === 0
        ? choice
        : { ...choice, detail: shortPath(choice.codebase.rootPath, others) };
    }),
    elsewhere: elsewhere.map((choice) => {
      const others = lookAlikes(choice, elsewhere, choice.detail);
      return others.length === 0
        ? choice
        : {
            ...choice,
            detail: `${choice.detail} · ${shortPath(choice.codebase.rootPath, others)}`,
          };
    }),
  };
};

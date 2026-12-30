import type { WorkspaceRole } from "@zeke/shared";
import { externalCompanyOf } from "@zeke/shared/externalCompanies";
import { roleName } from "./roles.ts";

/**
 * The plain rules behind the Members page's directory (`members.tsx`): its
 * role filter, its counts, and its search. No React here, so tests call
 * them directly.
 */

/** The role filter's pills, in the order the page shows them. */
export const roleFilters = ["all", "owner", "admin", "member", "guest"] as const;

export type RoleFilter = (typeof roleFilters)[number];

export const roleFilterTitles: Readonly<Record<RoleFilter, string>> = {
  all: "All",
  ...roleName,
};

/** "No guests in this workspace.": each pill's people, in lower case. */
export const roleFilterPlurals: Readonly<Record<RoleFilter, string>> = {
  all: "people",
  owner: "owners",
  admin: "admins",
  member: "members",
  guest: "guests",
};

/** What the directory needs of a person. */
export interface DirectoryPerson {
  readonly name: string;
  readonly email: string;
  readonly role: WorkspaceRole;
}

/** How many people each pill stands for. */
export function roleFilterCounts(
  people: ReadonlyArray<DirectoryPerson>,
): Readonly<Record<RoleFilter, number>> {
  const counts = { all: people.length, owner: 0, admin: 0, member: 0, guest: 0 };
  for (const person of people) {
    counts[person.role] += 1;
  }
  return counts;
}

/** What the search compares: lower case, spaces around it trimmed. */
export const directoryNeedle = (query: string) => query.trim().toLocaleLowerCase();

/**
 * Whether a person matches the search, by name, email, role, or the
 * company a guest comes from (`externalCompanyOf`).
 */
export function matchesDirectorySearch(person: DirectoryPerson, needle: string): boolean {
  if (needle === "") {
    return true;
  }
  const company = person.role === "guest" ? externalCompanyOf(person.email) : null;
  return (
    person.name.toLocaleLowerCase().includes(needle) ||
    person.email.toLocaleLowerCase().includes(needle) ||
    roleName[person.role].toLocaleLowerCase().includes(needle) ||
    (company !== null && company.includes(needle))
  );
}

/** The people the pill and the search leave, in the order given. */
export function directoryPeople<Person extends DirectoryPerson>(
  people: ReadonlyArray<Person>,
  filter: RoleFilter,
  query: string,
): ReadonlyArray<Person> {
  const needle = directoryNeedle(query);
  return people.filter(
    (person) =>
      (filter === "all" || person.role === filter) && matchesDirectorySearch(person, needle),
  );
}

import type { StudioSettings } from "@zeke/shared";
import {
  defaultStudioSettings,
  type ResolvedStudioSettingsValue,
  type StudioCodebaseStorageSetting,
} from "@zeke/shared/studioTitles";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { inStudioTransaction, nowIso } from "./studioRows.ts";
import { StudioInvalidInputError } from "./studioStoreErrors.ts";
import {
  assertGuard,
  isStudioCodebaseStorageSetting,
  isStudioMaxRunningThreads,
  isStudioTitleModelSetting,
} from "./studioValidation.ts";

/**
 * This scope's Studio preferences, one JSON value per key in
 * `studio_settings`. Kept in the scope's database so they never leave this
 * computer. A missing or unreadable value reads as its default.
 */

const titleModelKey = "title_model";
const codebaseStorageKey = "codebase_storage";
const autoManageClonedReposKey = "auto_manage_cloned_repos";
const autoManageCreatedProjectsKey = "auto_manage_created_projects";
const copyPrivateFilesKey = "copy_private_files";
const maxRunningThreadsKey = "max_running_threads";
const fullAccessMaySendKey = "full_access_may_send";
const fullAccessMayEditSpacesKey = "full_access_may_edit_spaces";
const fullAccessMayEditPersonalKey = "full_access_may_edit_personal";
const fullAccessMayUseAppsKey = "full_access_may_use_apps";

const isValidStorageSetting = (value: unknown): value is StudioCodebaseStorageSetting =>
  isStudioCodebaseStorageSetting(value) &&
  (value.kind === "studio" || (path.isAbsolute(value.rootPath) && !value.rootPath.includes("\0")));

export const makeSettingsOps = (args: {
  readonly db: DatabaseSync;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  const { db, runOp } = args;

  const selectSettingStmt = db.prepare(
    "SELECT value_json FROM studio_settings WHERE setting_key = ?",
  );
  const upsertSettingStmt = db.prepare(
    `INSERT INTO studio_settings (setting_key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT (setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  );

  const readTitleModel = (): ResolvedStudioSettingsValue["titleModel"] => {
    const raw = selectSettingStmt.get(titleModelKey)?.value_json;
    if (typeof raw !== "string") {
      return defaultStudioSettings.titleModel;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return isStudioTitleModelSetting(parsed) ? parsed : defaultStudioSettings.titleModel;
    } catch {
      return defaultStudioSettings.titleModel;
    }
  };

  const readCodebaseStorage = (): ResolvedStudioSettingsValue["codebaseStorage"] => {
    const raw = selectSettingStmt.get(codebaseStorageKey)?.value_json;
    if (typeof raw !== "string") {
      return defaultStudioSettings.codebaseStorage;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return isValidStorageSetting(parsed) ? parsed : defaultStudioSettings.codebaseStorage;
    } catch {
      return defaultStudioSettings.codebaseStorage;
    }
  };

  const readBooleanSetting = (key: string, fallback: boolean): boolean => {
    const raw = selectSettingStmt.get(key)?.value_json;
    if (typeof raw !== "string") {
      return fallback;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === "boolean" ? parsed : fallback;
    } catch {
      return fallback;
    }
  };

  const readMaxRunningThreads = (): number => {
    const raw = selectSettingStmt.get(maxRunningThreadsKey)?.value_json;
    if (typeof raw !== "string") {
      return defaultStudioSettings.maxRunningThreads;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return isStudioMaxRunningThreads(parsed) ? parsed : defaultStudioSettings.maxRunningThreads;
    } catch {
      return defaultStudioSettings.maxRunningThreads;
    }
  };

  const readAll = (): ResolvedStudioSettingsValue => ({
    titleModel: readTitleModel(),
    codebaseStorage: readCodebaseStorage(),
    autoManageClonedRepos: readBooleanSetting(
      autoManageClonedReposKey,
      defaultStudioSettings.autoManageClonedRepos,
    ),
    autoManageCreatedProjects: readBooleanSetting(
      autoManageCreatedProjectsKey,
      defaultStudioSettings.autoManageCreatedProjects,
    ),
    copyPrivateFiles: readBooleanSetting(
      copyPrivateFilesKey,
      defaultStudioSettings.copyPrivateFiles,
    ),
    maxRunningThreads: readMaxRunningThreads(),
    fullAccessMaySend: readBooleanSetting(
      fullAccessMaySendKey,
      defaultStudioSettings.fullAccessMaySend,
    ),
    fullAccessMayEditSpaces: readBooleanSetting(
      fullAccessMayEditSpacesKey,
      defaultStudioSettings.fullAccessMayEditSpaces,
    ),
    fullAccessMayEditPersonal: readBooleanSetting(
      fullAccessMayEditPersonalKey,
      defaultStudioSettings.fullAccessMayEditPersonal,
    ),
    fullAccessMayUseApps: readBooleanSetting(
      fullAccessMayUseAppsKey,
      defaultStudioSettings.fullAccessMayUseApps,
    ),
  });

  return {
    getSettings: (): StudioSettings => runOp("get_settings", readAll),

    /** `onSaved` runs in the same step as the save, for what must not see one without the other. */
    updateSettings: (patch: Partial<StudioSettings>, onSaved?: () => void): StudioSettings =>
      runOp("update_settings", () => {
        if (patch.titleModel !== undefined) {
          assertGuard(
            "settings",
            "titleModel",
            "invalid_title_model",
            isStudioTitleModelSetting,
            patch.titleModel,
          );
        }
        if (patch.codebaseStorage !== undefined) {
          assertGuard(
            "settings",
            "codebaseStorage",
            "invalid_codebase_storage",
            isValidStorageSetting,
            patch.codebaseStorage,
          );
        }
        if (
          patch.autoManageClonedRepos !== undefined &&
          typeof patch.autoManageClonedRepos !== "boolean"
        ) {
          throw new StudioInvalidInputError({
            entity: "settings",
            field: "autoManageClonedRepos",
            reason: "expected_boolean",
          });
        }
        if (
          patch.autoManageCreatedProjects !== undefined &&
          typeof patch.autoManageCreatedProjects !== "boolean"
        ) {
          throw new StudioInvalidInputError({
            entity: "settings",
            field: "autoManageCreatedProjects",
            reason: "expected_boolean",
          });
        }
        if (patch.copyPrivateFiles !== undefined && typeof patch.copyPrivateFiles !== "boolean") {
          throw new StudioInvalidInputError({
            entity: "settings",
            field: "copyPrivateFiles",
            reason: "expected_boolean",
          });
        }
        if (patch.fullAccessMaySend !== undefined && typeof patch.fullAccessMaySend !== "boolean") {
          throw new StudioInvalidInputError({
            entity: "settings",
            field: "fullAccessMaySend",
            reason: "expected_boolean",
          });
        }
        if (
          patch.fullAccessMayEditSpaces !== undefined &&
          typeof patch.fullAccessMayEditSpaces !== "boolean"
        ) {
          throw new StudioInvalidInputError({
            entity: "settings",
            field: "fullAccessMayEditSpaces",
            reason: "expected_boolean",
          });
        }
        if (
          patch.fullAccessMayEditPersonal !== undefined &&
          typeof patch.fullAccessMayEditPersonal !== "boolean"
        ) {
          throw new StudioInvalidInputError({
            entity: "settings",
            field: "fullAccessMayEditPersonal",
            reason: "expected_boolean",
          });
        }
        if (
          patch.fullAccessMayUseApps !== undefined &&
          typeof patch.fullAccessMayUseApps !== "boolean"
        ) {
          throw new StudioInvalidInputError({
            entity: "settings",
            field: "fullAccessMayUseApps",
            reason: "expected_boolean",
          });
        }
        if (patch.maxRunningThreads !== undefined) {
          assertGuard(
            "settings",
            "maxRunningThreads",
            "invalid_max_running_threads",
            isStudioMaxRunningThreads,
            patch.maxRunningThreads,
          );
        }
        const saved = inStudioTransaction(db, () => {
          const at = nowIso();
          if (patch.titleModel !== undefined) {
            upsertSettingStmt.run(titleModelKey, JSON.stringify(patch.titleModel), at);
          }
          if (patch.codebaseStorage !== undefined) {
            upsertSettingStmt.run(codebaseStorageKey, JSON.stringify(patch.codebaseStorage), at);
          }
          if (patch.autoManageClonedRepos !== undefined) {
            upsertSettingStmt.run(
              autoManageClonedReposKey,
              JSON.stringify(patch.autoManageClonedRepos),
              at,
            );
          }
          if (patch.autoManageCreatedProjects !== undefined) {
            upsertSettingStmt.run(
              autoManageCreatedProjectsKey,
              JSON.stringify(patch.autoManageCreatedProjects),
              at,
            );
          }
          if (patch.copyPrivateFiles !== undefined) {
            upsertSettingStmt.run(copyPrivateFilesKey, JSON.stringify(patch.copyPrivateFiles), at);
          }
          if (patch.maxRunningThreads !== undefined) {
            upsertSettingStmt.run(
              maxRunningThreadsKey,
              JSON.stringify(patch.maxRunningThreads),
              at,
            );
          }
          if (patch.fullAccessMaySend !== undefined) {
            upsertSettingStmt.run(
              fullAccessMaySendKey,
              JSON.stringify(patch.fullAccessMaySend),
              at,
            );
          }
          if (patch.fullAccessMayEditSpaces !== undefined) {
            upsertSettingStmt.run(
              fullAccessMayEditSpacesKey,
              JSON.stringify(patch.fullAccessMayEditSpaces),
              at,
            );
          }
          if (patch.fullAccessMayEditPersonal !== undefined) {
            upsertSettingStmt.run(
              fullAccessMayEditPersonalKey,
              JSON.stringify(patch.fullAccessMayEditPersonal),
              at,
            );
          }
          if (patch.fullAccessMayUseApps !== undefined) {
            upsertSettingStmt.run(
              fullAccessMayUseAppsKey,
              JSON.stringify(patch.fullAccessMayUseApps),
              at,
            );
          }
          return readAll();
        });
        onSaved?.();
        return saved;
      }),
  };
};

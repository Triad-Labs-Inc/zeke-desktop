import type { StudioSettings } from "@zeke/shared";
import { defaultStudioSettings } from "@zeke/shared/studioTitles";
import type { DatabaseSync } from "node:sqlite";
import { inStudioTransaction, nowIso } from "./studioRows.ts";
import { assertGuard, isStudioTitleModelSetting } from "./studioValidation.ts";

/**
 * This scope's Studio preferences, one JSON value per key in
 * `studio_settings`. Kept in the scope's database so they never leave this
 * computer. A missing or unreadable value reads as its default.
 */

const titleModelKey = "title_model";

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

  const readTitleModel = (): StudioSettings["titleModel"] => {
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

  return {
    getSettings: (): StudioSettings =>
      runOp("get_settings", () => ({ titleModel: readTitleModel() })),

    updateSettings: (patch: Partial<StudioSettings>): StudioSettings =>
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
        return inStudioTransaction(db, () => {
          if (patch.titleModel !== undefined) {
            upsertSettingStmt.run(titleModelKey, JSON.stringify(patch.titleModel), nowIso());
          }
          return { titleModel: readTitleModel() };
        });
      }),
  };
};

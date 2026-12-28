import type { Trx } from "../db/db.js";
import { isLang, type Lang } from "./noticeLanguage.js";

/** contract.json#noticeLanguage.appLanguage: what a profile save says about the language the app shows. */
type Save = { expectedVersion?: number; language?: string; appLanguage?: string };

/** The app's own small save, { appLanguage } alone: no version is asked and none is raised. A language not known here is ignored. */
export const isReport = (save: Save): boolean => save.expectedVersion === undefined;
export async function saveReport(trx: Trx, actor: "rider" | "driver", id: string, save: Save): Promise<void> {
  const app_language = save.appLanguage;
  if (!isLang(app_language)) return;
  if (actor === "rider") await trx.updateTable("riders").set({ app_language }).where("rider_id", "=", id).where("app_language", "is distinct from", app_language).execute();
  else await trx.updateTable("drivers").set({ app_language }).where("driver_id", "=", id).where("app_language", "is distinct from", app_language).execute();
}

/**
 * The same in a usual save. A change of the account's language without appLanguage comes from an app that does not report:
 * the older report is emptied, so his choice counts again.
 */
export function appLanguageOf(save: Save, stored: string | null): { app_language?: Lang | null } {
  if (isLang(save.appLanguage)) return { app_language: save.appLanguage };
  return save.appLanguage === undefined && save.language !== undefined && save.language !== stored ? { app_language: null } : {};
}

/**
 * petName.ts
 * ----------
 * One source of truth for the pet's display name. The user can set a custom
 * name in Settings (`PetConfig.name`); when unset we fall back to the global
 * default below. Used to replace every hard-coded "kucing" across the UI so the
 * pet is referred to by its name everywhere.
 */

import { invoke } from "@tauri-apps/api/core";

/** Fallback display name when the user hasn't set a custom one. */
export const DEFAULT_PET_NAME = "Mochi";

/** The pet's display name: the user's custom name, or the global default. */
export function resolvePetName(name: string | null | undefined): string {
  return (name ?? "").trim() || DEFAULT_PET_NAME;
}

/** Read the saved name from config (best-effort), resolved to a display name. */
export async function loadPetName(): Promise<string> {
  try {
    const cfg = await invoke<{ name?: string | null }>("get_config");
    return resolvePetName(cfg.name);
  } catch {
    return DEFAULT_PET_NAME;
  }
}

/** Fill every `.petname` placeholder in the document with `name`. */
export function fillPetName(name: string): void {
  document.querySelectorAll<HTMLElement>(".petname").forEach((el) => {
    el.textContent = name;
  });
}

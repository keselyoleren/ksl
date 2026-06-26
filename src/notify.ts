/**
 * notify.ts
 * ---------
 * Thin wrapper over the Tauri notification plugin. Requests OS permission once
 * (lazily, on first use), caches the result, and never throws — a denied or
 * unavailable notification just no-ops so the in-app speech bubble still works.
 */

import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";

let granted: boolean | undefined;

async function ensurePermission(): Promise<boolean> {
  if (granted !== undefined) return granted;
  try {
    let ok = await isPermissionGranted();
    if (!ok) ok = (await requestPermission()) === "granted";
    granted = ok;
  } catch (e) {
    console.error("notification permission check failed", e);
    granted = false;
  }
  return granted;
}

/** Fire a native OS notification (best-effort; silently skips if blocked). */
export async function notify(title: string, body: string): Promise<void> {
  try {
    if (!(await ensurePermission())) return;
    sendNotification({ title, body });
  } catch (e) {
    console.error("sendNotification failed", e);
  }
}

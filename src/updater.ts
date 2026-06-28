// Self-update: checks the signed `latest.json` on GitHub Releases and, if a
// newer version exists, asks the user, downloads + installs it, then relaunches.
//
// Hosting + signing live in tauri.conf.json (`plugins.updater`) and the CI
// release workflow; this module is just the runtime trigger.
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { ask, message } from "@tauri-apps/plugin-dialog";

// macOS auto-update is intentionally disabled for now: the app is not yet
// Apple code-signed/notarized, so an in-place updated bundle can be blocked by
// Gatekeeper on relaunch. macOS users update by re-downloading the .dmg from
// the landing page. Remove this guard once signing + notarization are set up.
const isMacOS = /Mac|iPhone|iPad/i.test(navigator.userAgent);

/**
 * Check for an update and, with the user's consent, install + relaunch.
 * Always best-effort — never throws into the caller.
 *
 * @param notifyWhenUpToDate  show a "you're on the latest version" dialog when
 *   no update is found (use for an explicit, user-triggered "Check for updates").
 */
export async function checkForUpdates(notifyWhenUpToDate = false): Promise<void> {
  // Skip in `tauri dev` (vite dev server) — only the bundled app self-updates.
  if (import.meta.env.DEV) return;
  if (isMacOS) return;

  try {
    const update = await check();
    if (!update) {
      if (notifyWhenUpToDate) {
        await message("Kamu sudah pakai versi terbaru 🐾", {
          title: "Keselyoleren",
          kind: "info",
        });
      }
      return;
    }

    const accepted = await ask(
      `Versi baru ${update.version} tersedia${
        update.body ? `:\n\n${update.body}` : ""
      }\n\nUpdate sekarang? Aku bakal restart sebentar ya 🐾`,
      {
        title: "Update tersedia",
        kind: "info",
        okLabel: "Update sekarang",
        cancelLabel: "Nanti",
      },
    );
    if (!accepted) return;

    await update.downloadAndInstall();
    await relaunch();
  } catch (e) {
    // Network down, endpoint unreachable, signature mismatch, etc. — stay quiet
    // on the auto-check; surface only when the user asked explicitly.
    console.error("update check failed", e);
    if (notifyWhenUpToDate) {
      await message("Gagal cek update. Coba lagi nanti ya 🐱", {
        title: "Keselyoleren",
        kind: "warning",
      });
    }
  }
}

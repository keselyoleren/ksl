/**
 * onboarding.ts
 * -------------
 * First-run window (macOS) that explains why the cat needs Accessibility and
 * opens the right settings pane in one click. The Rust key worker emits
 * `accessibility-granted` the moment permission lands (no relaunch), so this
 * window celebrates and closes itself automatically.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { loadPetName, fillPetName } from "./petName";

// Refer to the pet by its name (custom or global default).
void loadPetName().then(fillPetName);

const win = getCurrentWindow();
const openBtn = document.getElementById("open") as HTMLButtonElement;
const laterBtn = document.getElementById("later") as HTMLButtonElement;
const status = document.getElementById("status") as HTMLParagraphElement;

function setStatus(text: string, ok = false): void {
  status.hidden = false;
  status.textContent = text;
  status.classList.toggle("ok", ok);
}

openBtn.addEventListener("click", () => {
  invoke("open_accessibility_settings").catch((e) =>
    console.error("open_accessibility_settings failed", e),
  );
  setStatus("Menunggu izin dinyalakan… (jendela ini menutup sendiri saat selesai)");
});

laterBtn.addEventListener("click", () => void win.close());

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") void win.close();
});

// The instant access is granted, thank the user and bow out.
void listen("accessibility-granted", () => {
  setStatus("Izin diberikan! Sampai jumpa di layar 🎉", true);
  openBtn.disabled = true;
  laterBtn.disabled = true;
  window.setTimeout(() => void win.close(), 1400);
});

/**
 * menu.ts
 * -------
 * Drives the standalone right-click menu window. The cat widget window is
 * resizable (scroll-to-resize), so the menu used to be clipped/scaled by it.
 * Hosting the menu in its own fixed-size window keeps it constant.
 *
 * This window only *reports* the chosen action back to the main window (via a
 * `menu-action` event); the main window owns all the handlers, so there is a
 * single source of truth for skin swapping, reset, settings and quit.
 */

import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { LogicalSize } from "@tauri-apps/api/dpi";

const win = getCurrentWindow();
const panel = document.getElementById("menu") as HTMLUListElement;

function dismiss(): void {
  void win.hide();
}

/** Shrink-wrap the window to the panel so there is no dead transparent area. */
async function fitToPanel(): Promise<void> {
  const rect = panel.getBoundingClientRect();
  // rect already includes the 6px top/left inset; add 6px again for the shadow.
  await win.setSize(new LogicalSize(Math.ceil(rect.right) + 6, Math.ceil(rect.bottom) + 6));
}

panel.addEventListener("click", (e) => {
  const li = (e.target as HTMLElement).closest("li[data-action]") as HTMLElement | null;
  if (!li?.dataset.action) return;
  void emit("menu-action", li.dataset.action);
  dismiss();
});

// Dismiss when the menu loses focus, on Escape, or on a click in the margin.
window.addEventListener("blur", dismiss);
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") dismiss();
});
window.addEventListener("mousedown", (e) => {
  if (!panel.contains(e.target as Node)) dismiss();
});

void fitToPanel();

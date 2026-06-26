/**
 * settings.ts
 * -----------
 * Drives the standalone settings window:
 *   - upload / pick a custom idle & typing image (click button or drag-drop)
 *   - clear a slot back to the generated default
 *   - adjust the cat's size
 * Every change is persisted via `save_config` and broadcast with a
 * `config-updated` event so the live widget reapplies it without a restart.
 */

import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { catStyleById, CAT_STYLES } from "./catStyles";
import type { GeneratedSkins } from "./pixelArt";

/** Mirrors the Rust `PetConfig` struct. */
interface PetConfig {
  idle_skin: string | null;
  typing_skin: string | null;
  preset: string | null;
  scale: number | null;
}

type Kind = "idle" | "typing";

const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "bmp"];

let config: PetConfig = { idle_skin: null, typing_skin: null, preset: null, scale: null };

/** Preview frames for the currently selected style. */
let presetSkins: GeneratedSkins = catStyleById(null).preview();

// ------------------------------------------------------------------ //
// DOM helpers
// ------------------------------------------------------------------ //

const cards: Record<Kind, HTMLElement> = {
  idle: document.querySelector('.card[data-kind="idle"]')!,
  typing: document.querySelector('.card[data-kind="typing"]')!,
};
const sizeInput = document.getElementById("size") as HTMLInputElement;
const sizeValue = document.getElementById("sizeValue") as HTMLOutputElement;
const presetsGrid = document.getElementById("presets") as HTMLDivElement;

function skinPath(kind: Kind): string | null {
  return kind === "idle" ? config.idle_skin : config.typing_skin;
}

function setSkinPath(kind: Kind, path: string | null): void {
  if (kind === "idle") config.idle_skin = path;
  else config.typing_skin = path;
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** Repaint a card's preview thumbnail + filename label. */
function renderCard(kind: Kind): void {
  const path = skinPath(kind);
  const img = cards[kind].querySelector<HTMLImageElement>(".card__img")!;
  const name = cards[kind].querySelector<HTMLElement>("[data-name]")!;
  if (path) {
    img.src = `${convertFileSrc(path)}?v=${Date.now()}`;
    name.textContent = basename(path);
  } else {
    img.src = kind === "idle" ? presetSkins.idle : presetSkins.typing[0];
    name.textContent = catStyleById(config.preset).name;
  }
}

/** Build the style swatch buttons once. */
function buildPresets(): void {
  for (const style of CAT_STYLES) {
    const btn = document.createElement("button");
    btn.className = "preset";
    btn.dataset.id = style.id;
    btn.innerHTML = `<img alt="${style.name}" src="${style.preview().idle}" /><span>${style.name}</span>`;
    btn.addEventListener("click", () => void choosePreset(style.id));
    presetsGrid.appendChild(btn);
  }
}

/** Highlight the active style swatch. */
function markActivePreset(): void {
  const active = catStyleById(config.preset).id;
  presetsGrid.querySelectorAll<HTMLElement>(".preset").forEach((el) => {
    el.classList.toggle("is-active", el.dataset.id === active);
  });
}

function render(): void {
  presetSkins = catStyleById(config.preset).preview();
  renderCard("idle");
  renderCard("typing");
  markActivePreset();
  const scale = config.scale && config.scale > 0 ? Math.round(config.scale) : 220;
  sizeInput.value = String(scale);
  sizeValue.textContent = `${scale} px`;
}

// ------------------------------------------------------------------ //
// Persistence — save + broadcast so the widget live-updates
// ------------------------------------------------------------------ //

async function persist(): Promise<void> {
  try {
    await invoke("save_config", { config });
    await emit("config-updated");
  } catch (e) {
    console.error("persist failed", e);
  }
}

// ------------------------------------------------------------------ //
// Preset & skin actions
// ------------------------------------------------------------------ //

/** Switch the built-in cat style. Uploaded images (if any) still override it. */
async function choosePreset(id: string): Promise<void> {
  config.preset = id;
  render();
  await persist();
}

/** Import a chosen file into app data and assign it to a slot. */
async function setSkin(kind: Kind, srcPath: string): Promise<void> {
  try {
    const stored = await invoke<string>("import_image", { kind, src: srcPath });
    const previous = skinPath(kind);
    setSkinPath(kind, stored);
    // Clean up the file we just replaced (only if it was one of ours).
    if (previous) await invoke("remove_imported_image", { path: previous }).catch(() => {});
    renderCard(kind);
    await persist();
  } catch (e) {
    console.error("setSkin failed", e);
  }
}

async function clearSkin(kind: Kind): Promise<void> {
  const previous = skinPath(kind);
  setSkinPath(kind, null);
  if (previous) await invoke("remove_imported_image", { path: previous }).catch(() => {});
  renderCard(kind);
  await persist();
}

async function pickSkin(kind: Kind): Promise<void> {
  const selected = await open({
    multiple: false,
    directory: false,
    filters: [{ name: "Gambar", extensions: IMAGE_EXTENSIONS }],
  });
  if (typeof selected === "string") await setSkin(kind, selected);
}

// ------------------------------------------------------------------ //
// Wiring
// ------------------------------------------------------------------ //

for (const kind of ["idle", "typing"] as Kind[]) {
  cards[kind].querySelector("[data-pick]")!.addEventListener("click", () => void pickSkin(kind));
  cards[kind].querySelector("[data-clear]")!.addEventListener("click", () => void clearSkin(kind));
}

// Size slider — live (debounced) so dragging it resizes the cat smoothly.
let sizeTimer: number | undefined;
sizeInput.addEventListener("input", () => {
  const next = Number(sizeInput.value);
  sizeValue.textContent = `${next} px`;
  config.scale = next;
  if (sizeTimer) clearTimeout(sizeTimer);
  sizeTimer = window.setTimeout(() => void persist(), 120);
});

document.getElementById("resetAll")!.addEventListener("click", async () => {
  await clearSkin("idle");
  await clearSkin("typing");
  config.preset = null; // back to the classic white cat
  render();
  await persist();
});

// ------------------------------------------------------------------ //
// Drag & drop uploads (Tauri intercepts OS file drops as native events)
// ------------------------------------------------------------------ //

function previewAt(x: number, y: number): HTMLElement | null {
  const dpr = window.devicePixelRatio || 1;
  const el = document.elementFromPoint(x / dpr, y / dpr);
  return (el?.closest(".card") as HTMLElement | null)?.querySelector(".card__preview") ?? null;
}

function clearDragHighlight(): void {
  document.querySelectorAll(".card__preview.is-dragover").forEach((n) => n.classList.remove("is-dragover"));
}

getCurrentWebview()
  .onDragDropEvent((event) => {
    const p = event.payload;
    if (p.type === "enter" || p.type === "over") {
      clearDragHighlight();
      previewAt(p.position.x, p.position.y)?.classList.add("is-dragover");
    } else if (p.type === "leave") {
      clearDragHighlight();
    } else if (p.type === "drop") {
      const preview = previewAt(p.position.x, p.position.y);
      clearDragHighlight();
      const card = preview?.closest(".card") as HTMLElement | null;
      const file = p.paths?.[0];
      if (card && file) void setSkin(card.dataset.kind as Kind, file);
    }
  })
  .catch((e) => console.error("drag-drop listener failed", e));

// ------------------------------------------------------------------ //
// Bootstrap
// ------------------------------------------------------------------ //

buildPresets();

(async () => {
  try {
    config = await invoke<PetConfig>("get_config");
  } catch (e) {
    console.error("get_config failed; using defaults", e);
  }
  render();
})();

/**
 * main.ts
 * -------
 * Wires the cat sprite to the Rust backend:
 *   - listens for global "key-down" / "key-up" events and swaps the sprite
 *   - scroll-to-resize (delegates the actual window resize to Rust)
 *   - right-click context menu to swap / reset skins and quit
 *   - loads & persists config (custom skin paths + last size)
 */

import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import { catStyleById, type CatStyle } from "./catStyles";

/** Image formats the user may upload as a custom skin. */
const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "bmp"];

/** Mirrors the Rust `PetConfig` struct (serde => snake_case keys). */
interface PetConfig {
  idle_skin: string | null;
  typing_skin: string | null;
  preset: string | null;
  scale: number | null;
}

const pet = document.getElementById("pet") as HTMLImageElement;
const eyes = document.getElementById("eyes") as HTMLDivElement;
const stage = document.getElementById("stage") as HTMLDivElement;
const cat = document.getElementById("cat") as HTMLDivElement;
const zzz = document.getElementById("zzz") as HTMLDivElement;
const sweat = document.getElementById("sweat") as HTMLDivElement;
const appWindow = getCurrentWindow();

// Seed from the default style (Bongo Cat) so the first paint is correct even
// before the saved config loads.
const defaults = catStyleById(null).skins();

let config: PetConfig = { idle_skin: null, typing_skin: null, preset: null, scale: null };
let idleSrc = defaults.idle;
let typingFrames: string[] = defaults.typing;
let typingIndex = 0;
let typing = false;

// ------------------------------------------------------------------ //
// Cursor-tracking eyes (overlay, default cat only)
// ------------------------------------------------------------------ //

/**
 * (Re)build the two pupil elements for the active style. Each style supplies
 * its own eye layout (`EyeSpec`) in its art grid, so the overlay lines up with
 * either the drawn cats (64-grid) or the Bongo PNG (480-grid). The whole cat
 * stays still — only these pupils move toward the cursor.
 */
function rebuildEyes(style: CatStyle): void {
  eyes.replaceChildren();
  const spec = style.eyeSpec;
  if (!spec) return;

  const pct = (v: number) => (v / spec.grid) * 100;
  // Eye-box size as a % of the (square) stage.
  const boxPct = (spec.box / spec.grid) * 100;
  // Pupil size as a % of its containing eye box.
  const pupilPct = (spec.pupil / spec.box) * 100;
  // Max travel as a % of the pupil's own box (translate % is element-relative).
  const rangePct = (spec.travel / spec.pupil) * 100;

  eyes.style.setProperty("--box", `${boxPct}%`);
  eyes.style.setProperty("--pupil", `${pupilPct}%`);
  eyes.style.setProperty("--rng", `${rangePct}%`);
  // Square (pixel) pupils for Bongo, round pupils for the drawn cats.
  eyes.classList.toggle("square", !spec.round);

  for (const e of spec.eyes) {
    const eye = document.createElement("div");
    eye.className = "eye";
    eye.style.left = `${pct(e.x)}%`;
    eye.style.top = `${pct(e.y)}%`;
    // Mask the baked-in eye underneath (Bongo only), so we don't get a
    // double eye when the pupil shifts.
    if (spec.mask) eye.style.background = spec.mask;
    const pupil = document.createElement("div");
    pupil.className = "pupil";
    eye.appendChild(pupil);
    eyes.appendChild(eye);
  }
}

/**
 * Pupils overlay any `tracksEyes` style whose face isn't hidden by an uploaded
 * image. Custom uploads keep their own baked-in face, so the overlay stays
 * hidden for the pose they cover.
 */
function shouldOverlayEyes(): boolean {
  const style = catStyleById(config.preset);
  if (!style.tracksEyes) return false;
  return typing ? config.typing_skin === null : config.idle_skin === null;
}

function updateEyesVisibility(): void {
  eyes.hidden = !shouldOverlayEyes();
}

// ------------------------------------------------------------------ //
// Skin resolution
// ------------------------------------------------------------------ //

/** Build an asset:// URL for a local file, cache-busted so edits refresh. */
function assetUrl(path: string): string {
  return `${convertFileSrc(path)}?v=${Date.now()}`;
}

/** Recompute the active idle/typing sources from the current config. */
function resolveSkins(): void {
  // The chosen style (generated palette or image sprite) provides the frames;
  // an uploaded image, if present, overrides the corresponding pose.
  const style = catStyleById(config.preset);
  const styleSkins = style.skins();
  idleSrc = config.idle_skin ? assetUrl(config.idle_skin) : styleSkins.idle;
  typingFrames = config.typing_skin ? [assetUrl(config.typing_skin)] : styleSkins.typing;
  typingIndex = 0;
  pet.src = typing ? typingFrames[0] : idleSrc;
  // Rebuild the pupil overlay for this style (layout differs per art grid)
  // and colour it to match.
  rebuildEyes(style);
  if (style.eyeColor) eyes.style.setProperty("--eye-color", style.eyeColor);
  updateEyesVisibility();
}

// ------------------------------------------------------------------ //
// Typing animation (driven by backend events)
// ------------------------------------------------------------------ //

function showTyping(): void {
  typing = true;
  // Alternate frames each keystroke for a lively "bongo" effect.
  typingIndex = (typingIndex + 1) % typingFrames.length;
  pet.src = typingFrames[typingIndex];
  updateEyesVisibility();
}

function showIdle(): void {
  typing = false;
  pet.src = idleSrc;
  updateEyesVisibility();
}

// ------------------------------------------------------------------ //
// Moods — a tiny bit of "smarts": the cat tires out from frantic typing
// and dozes off when left alone.
//
//   tired  : many keystrokes within TYPING_WINDOW -> weary shake + sweat,
//            recovers once the pace drops back down.
//   sleepy : no key *or* mouse activity for SLEEP_AFTER -> closes its eyes
//            and floats "z"s, until any input wakes it.
// ------------------------------------------------------------------ //

/** Idle this long (ms) with zero key/mouse activity before dozing off. */
const SLEEP_AFTER = 30_000;
/** Sliding window (ms) over which we measure typing intensity. */
const TYPING_WINDOW = 12_000;
/** Keystrokes within the window that tip the cat into "tired". */
const TIRED_ENTER = 55;
/** Once the windowed count falls to this, the cat catches its breath. */
const TIRED_EXIT = 22;

/** Timestamps of recent keystrokes, pruned to the sliding window. */
let keystrokes: number[] = [];
let lastActivity = Date.now();
let tired = false;
let sleepy = false;

function pruneKeystrokes(now: number): void {
  const cutoff = now - TYPING_WINDOW;
  while (keystrokes.length && keystrokes[0] < cutoff) keystrokes.shift();
}

/** Reflect the current mood flags onto the DOM (classes + overlays). */
function applyMoods(): void {
  stage.classList.toggle("tired", tired);
  stage.classList.toggle("sleepy", sleepy);
  eyes.classList.toggle("sleepy", sleepy);
  // A sleeping cat is resting, not sweating — don't show both at once.
  sweat.hidden = !tired || sleepy;
  zzz.hidden = !sleepy;
}

/** Any genuine user input (keypress or mouse move) resets the idle clock. */
function registerActivity(): void {
  lastActivity = Date.now();
  if (sleepy) {
    sleepy = false;
    applyMoods();
  }
}

/** Called on every key press edge from the backend. */
function onKeystroke(): void {
  const now = Date.now();
  keystrokes.push(now);
  pruneKeystrokes(now);
  registerActivity();
  if (!tired && keystrokes.length >= TIRED_ENTER) {
    tired = true;
    applyMoods();
  }
}

/** Periodic check: cool the cat down, or let it fall asleep. */
function moodTick(): void {
  const now = Date.now();
  pruneKeystrokes(now);
  let changed = false;
  if (tired && keystrokes.length <= TIRED_EXIT) {
    tired = false;
    changed = true;
  }
  if (!sleepy && now - lastActivity >= SLEEP_AFTER) {
    sleepy = true;
    tired = false; // a dozing cat isn't "tired", it's out cold
    changed = true;
  }
  if (changed) applyMoods();
}

// ------------------------------------------------------------------ //
// Config persistence (debounced so scrolling doesn't hammer the disk)
// ------------------------------------------------------------------ //

let saveTimer: number | undefined;
function persistConfig(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    invoke("save_config", { config }).catch((e) => console.error("save_config failed", e));
  }, 250);
}

// ------------------------------------------------------------------ //
// Context menu
// ------------------------------------------------------------------ //

async function pickSkin(kind: "idle" | "typing"): Promise<void> {
  const selected = await open({
    multiple: false,
    directory: false,
    filters: [{ name: "Gambar", extensions: IMAGE_EXTENSIONS }],
  });
  if (typeof selected !== "string") return; // cancelled
  // Copy the upload into app data so it survives if the original is moved.
  const stored = await invoke<string>("import_image", { kind, src: selected });
  if (kind === "idle") config.idle_skin = stored;
  else config.typing_skin = stored;
  resolveSkins();
  persistConfig();
}

async function handleMenuAction(action: string): Promise<void> {
  switch (action) {
    case "settings":
      await invoke("open_settings").catch((e) => console.error("open_settings failed", e));
      break;
    case "idle":
      await pickSkin("idle");
      break;
    case "typing":
      await pickSkin("typing");
      break;
    case "reset":
      config.idle_skin = null;
      config.typing_skin = null;
      resolveSkins();
      persistConfig();
      break;
    case "quit":
      await appWindow.close();
      break;
  }
}

/** Re-read the saved config and reapply it (skins + size) without a restart. */
async function reloadConfig(): Promise<void> {
  try {
    config = await invoke<PetConfig>("get_config");
  } catch (e) {
    console.error("reloadConfig: get_config failed", e);
    return;
  }
  resolveSkins();
  if (config.scale && config.scale > 0) {
    invoke("set_window_size", { size: config.scale }).catch((e) =>
      console.error("set_window_size failed", e),
    );
  }
}

// ------------------------------------------------------------------ //
// Bootstrap
// ------------------------------------------------------------------ //

async function init(): Promise<void> {
  // Show something instantly while we load the saved config.
  pet.src = idleSrc;
  resolveSkins();
  updateEyesVisibility();

  try {
    config = await invoke<PetConfig>("get_config");
  } catch (e) {
    console.error("get_config failed; using defaults", e);
  }
  resolveSkins();

  // Restore the last window size.
  if (config.scale && config.scale > 0) {
    invoke("set_window_size", { size: config.scale }).catch((e) =>
      console.error("set_window_size failed", e),
    );
  }

  // Backend key events. A keystroke both animates the paws and feeds the
  // "tired" meter (and wakes the cat if it was asleep).
  await listen("key-down", () => {
    onKeystroke();
    showTyping();
  });
  await listen("key-up", () => showIdle());

  // Live-apply changes made in the settings window.
  await listen("config-updated", () => void reloadConfig());

  // The whole cat leans toward the global cursor, and the generated-cat
  // pupils (which inherit --lx/--ly) track it too. Mouse movement also
  // counts as activity, so the cat won't fall asleep while in use.
  await listen<[number, number]>("look", (e) => {
    const [lx, ly] = e.payload;
    cat.style.setProperty("--lx", String(lx));
    cat.style.setProperty("--ly", String(ly));
    registerActivity();
  });

  // Drive the tired/sleepy moods once a second.
  applyMoods();
  window.setInterval(moodTick, 1000);

  // Scroll-to-resize. Up = bigger, down = smaller; Rust clamps the range.
  window.addEventListener(
    "wheel",
    async (e) => {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 15 : -15;
      try {
        const newSize = await invoke<number>("resize_window", { delta });
        config.scale = newSize;
        persistConfig();
      } catch (err) {
        console.error("resize_window failed", err);
      }
    },
    { passive: false },
  );

  // Right-click opens the standalone, fixed-size menu window (menu.html);
  // it reports the chosen item back via the "menu-action" event below.
  window.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    invoke("open_context_menu").catch((err) => console.error("open_context_menu failed", err));
  });
  await listen<string>("menu-action", (e) => void handleMenuAction(e.payload));

  // Block browser-native zoom shortcuts that would scale the webview.
  window.addEventListener(
    "keydown",
    (e) => {
      if ((e.ctrlKey || e.metaKey) && ["=", "-", "+", "0"].includes(e.key)) {
        e.preventDefault();
      }
    },
    { passive: false },
  );
}

init().catch((e) => console.error("init failed", e));

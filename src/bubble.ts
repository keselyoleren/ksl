/**
 * bubble.ts
 * ---------
 * Drives the standalone speech-bubble window. The main widget emits
 * `bubble-show` / `bubble-hide` (from speech.ts); this window measures its
 * content, shrink-wraps itself to it, and parks just above (or, if there's no
 * room, just below) the cat widget — so text of any length fits, never clipped.
 *
 * Reliability: the window is created visible-but-off-screen (in Rust), so we
 * never call runtime `show()/hide()` (which can fail for a never-focused
 * transparent window on macOS). Instead we MOVE it on/off screen and fade the
 * panel. It's also click-through so it never blocks the desktop.
 */

import { getCurrentWindow, Window, currentMonitor } from "@tauri-apps/api/window";
import { LogicalSize, PhysicalPosition } from "@tauri-apps/api/dpi";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";

const win = getCurrentWindow();
const wrap = document.getElementById("wrap") as HTMLElement;
const bubble = document.getElementById("bubble") as HTMLElement;
const bubbleText = document.getElementById("bubbleText") as HTMLElement;

/** Gap (logical px) between the bubble's tail and the widget edge. */
const GAP = 8;
/** Tail's horizontal offset from the bubble's left edge (matches bubble.css). */
const TAIL_X = 28;
/** Where the window lives while idle (off any monitor). */
const OFFSCREEN = new PhysicalPosition(-10000, -10000);

/** Resize the window to the measured panel; returns physical size + scale. */
async function fitSize(): Promise<{ bw: number; bh: number; scale: number }> {
  const rect = wrap.getBoundingClientRect();
  const w = Math.ceil(rect.width);
  const h = Math.ceil(rect.height);
  await win.setSize(new LogicalSize(w, h));
  const scale = await win.scaleFactor().catch(() => 1);
  return { bw: w * scale, bh: h * scale, scale };
}

/** Position the (already-sized) window above/below the cat, clamped on-screen. */
async function positionNearCat(bw: number, bh: number, scale: number): Promise<void> {
  const mon = await currentMonitor().catch(() => null);
  let x: number;
  let y: number;
  let below = false;

  const main = await Window.getByLabel("main").catch(() => null);
  if (main) {
    const [pos, size] = await Promise.all([main.outerPosition(), main.innerSize()]);
    const gap = GAP * scale;
    // Sit the bubble up-and-to-the-right of the cat: the tail (~TAIL_X from the
    // bubble's left edge) lands above the cat's centre, and the body extends
    // rightward — matching a cat "speaking" from over its head.
    x = Math.round(pos.x + size.width / 2 - TAIL_X * scale);
    y = Math.round(pos.y - bh - gap);
    if (y < 0) {
      y = Math.round(pos.y + size.height + gap);
      below = true;
    }
  } else if (mon) {
    // Fallback: centre on the monitor so a message is never lost off-screen.
    x = Math.round(mon.position.x + (mon.size.width - bw) / 2);
    y = Math.round(mon.position.y + mon.size.height * 0.25);
  } else {
    x = 80;
    y = 80;
  }

  bubble.classList.toggle("below", below);

  if (mon) {
    x = Math.max(mon.position.x, Math.min(x, mon.position.x + mon.size.width - bw));
    y = Math.max(mon.position.y, Math.min(y, mon.position.y + mon.size.height - bh));
  }
  await win.setPosition(new PhysicalPosition(x, y));
}

let hideTimer: number | undefined;

async function show(text: string): Promise<void> {
  try {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = undefined;
    }
    bubbleText.textContent = text;
    bubble.classList.remove("show");
    // IMPORTANT: no requestAnimationFrame here. The window starts fully
    // off-screen, where macOS occludes it and never fires rAF callbacks — the
    // old `await nextFrame()` hung here forever, so the bubble was never moved
    // on-screen and never appeared. `getBoundingClientRect` forces layout
    // synchronously without rAF, so measuring works even while off-screen.
    await win.show().catch(() => {}); // ensure the window is realized/visible
    const { bw, bh, scale } = await fitSize();
    await positionNearCat(bw, bh, scale);
    await win.setAlwaysOnTop(true).catch(() => {});
    bubble.classList.add("show");
  } catch (e) {
    console.error("bubble show failed", e);
  }
}

async function hide(): Promise<void> {
  bubble.classList.remove("show");
  hideTimer = window.setTimeout(() => {
    void win.setPosition(OFFSCREEN);
  }, 200);
}

// Make the overlay click-through so it never intercepts desktop/app clicks.
void win.setIgnoreCursorEvents(true).catch(() => {});

void listen<string>("bubble-show", (e) => void show(e.payload));
void listen("bubble-hide", () => void hide());

// Tell the backend (terminal) that this webview is alive + listening.
void invoke("bubble_ready").catch(() => {});

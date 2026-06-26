/**
 * speech.ts
 * ---------
 * The widget-side speech queue. Messages are shown one at a time and driven
 * into the standalone bubble *window* (bubble.ts) via `bubble-show` /
 * `bubble-hide` events — so the bubble sizes itself to the text and is never
 * clipped by the small cat window. This module only owns the queue + timing.
 */

import { emit } from "@tauri-apps/api/event";

interface Msg {
  text: string;
  holdMs: number;
}

const queue: Msg[] = [];
let active = false;

const FADE_MS = 180;
const GAP_MS = 250;

// Kept for call-site compatibility; the bubble now lives in its own window.
export function initSpeech(): void {
  /* no-op: nothing to wire on the widget side anymore */
}

/** Queue a message to show above the cat for `holdMs` (default 3.8s). */
export function say(text: string, holdMs = 3800): void {
  queue.push({ text, holdMs });
  if (!active) void pump();
}

/**
 * Show an immediate, non-expiring "thinking" bubble (used while the AI is
 * composing a reply). It stays until the next `say()` overwrites it.
 */
export function sayThinking(text = "💭…"): void {
  void emit("bubble-show", text);
}

async function pump(): Promise<void> {
  active = true;
  while (queue.length) {
    const msg = queue.shift()!;
    await emit("bubble-show", msg.text);
    await wait(msg.holdMs);
    await emit("bubble-hide");
    await wait(FADE_MS + GAP_MS);
  }
  active = false;
}

function wait(ms: number): Promise<void> {
  return new Promise((r) => window.setTimeout(r, ms));
}

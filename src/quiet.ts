/**
 * quiet.ts
 * --------
 * The single gate that decides when the cat is allowed to be *proactive*
 * (unprompted chatter, nudges, push notifications). Two settings feed it:
 *
 *  - Quiet hours — a daily local-time window (wrap-around aware, e.g. 22→8)
 *    during which the cat stays silent and no push notifications fire.
 *  - Focus mode — while a focus session is running, mute proactive chatter so
 *    the user isn't interrupted by the very companion meant to help them focus.
 *
 * Pure module (no DOM/IPC), mirroring `reminders.ts` / `dialog.ts`. The widget
 * (`main.ts`) checks these at each proactive call-site; user-initiated speech
 * (chat replies, pet reactions) is never gated.
 */

import type { ProductivitySettings } from "./productivity";

/**
 * True when the local clock is inside the configured quiet-hours window.
 * Handles wrap-around: a window like 22→8 covers 22..24 ∪ 0..8. A window where
 * start === end is treated as "off" (zero-width), never the whole day.
 */
export function isQuietHours(s: ProductivitySettings, now: Date = new Date()): boolean {
  if (!s.quiet_hours_enabled) return false;
  const start = s.quiet_start_hour;
  const end = s.quiet_end_hour;
  if (start === end) return false;
  const h = now.getHours();
  return start < end ? h >= start && h < end : h >= start || h < end;
}

/**
 * True when the cat should withhold a proactive message right now — either
 * because it's quiet hours, or because focus mode is on and a focus session is
 * currently running. `focusing` is the live Pomodoro state from the caller.
 */
export function proactiveBlocked(
  s: ProductivitySettings,
  focusing: boolean,
  now: Date = new Date(),
): boolean {
  if (isQuietHours(s, now)) return true;
  if (s.focus_mode && focusing) return true;
  return false;
}

/**
 * reminders.ts
 * ------------
 * Health nudges that only run *while focusing*: a periodic "drink water" and
 * the 20-20-20 eye-rest rule (every 20 min, look 20ft away for 20s).
 *
 * Counters accrue one second per focusing tick and reset whenever focus stops
 * or pauses — so a break naturally restarts the cycle (breaks already rest the
 * eyes), and pausing freezes it. The widget feeds `tickReminders(isFocusing())`
 * from its master 1s interval and turns each fired reminder into a speech
 * bubble + notification.
 */

import type { ProductivitySettings } from "./productivity";

export type ReminderKind = "water" | "eye";

/** The 20-20-20 cadence is fixed by the rule itself (every 20 minutes). */
const EYE_INTERVAL_SEC = 20 * 60;

let getSettings: () => ProductivitySettings;
let onReminder: (kind: ReminderKind) => void;

let secSinceWater = 0;
let secSinceEye = 0;

export function initReminders(
  settingsGetter: () => ProductivitySettings,
  fire: (kind: ReminderKind) => void,
): void {
  getSettings = settingsGetter;
  onReminder = fire;
}

/** Reset both counters (focus ended/paused, or reminders disabled). */
function reset(): void {
  secSinceWater = 0;
  secSinceEye = 0;
}

/** Call once a second with whether the cat is actively focusing. */
export function tickReminders(focusing: boolean): void {
  const s = getSettings();
  if (!focusing || !s.health_reminders) {
    reset();
    return;
  }

  secSinceWater += 1;
  secSinceEye += 1;

  if (s.water_interval_min > 0 && secSinceWater >= s.water_interval_min * 60) {
    secSinceWater = 0;
    onReminder("water");
  }
  if (s.eye_2020_enabled && secSinceEye >= EYE_INTERVAL_SEC) {
    secSinceEye = 0;
    onReminder("eye");
  }
}

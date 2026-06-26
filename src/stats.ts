/**
 * stats.ts
 * --------
 * Owns the daily focus stats + streak. Holds the live `ProductivityState` in
 * memory, rolls the daily counters when the calendar day changes, and persists
 * (debounced) through the shared `productivity.ts` helpers.
 *
 * The widget feeds it: focus seconds as they accrue, and a "session completed"
 * signal which bumps the session count and recomputes the streak.
 */

import {
  type ProductivityState,
  defaultState,
  loadProductivity,
  saveProductivity,
  todayStr,
  yesterdayOf,
} from "./productivity";
import { levelForXp } from "./progress";

let state: ProductivityState = defaultState();
let saveTimer: number | undefined;

/** Load persisted state and normalize it to the current day. */
export async function initStats(): Promise<ProductivityState> {
  state = await loadProductivity();
  rollDayIfNeeded();
  return state;
}

/** The live state (settings/stats/todos) shared across modules. */
export function getState(): ProductivityState {
  return state;
}

/** Replace the in-memory state (e.g. after a `productivity-updated` reload). */
export function setState(next: ProductivityState): void {
  state = next;
  rollDayIfNeeded();
}

/** Debounced persist so frequent updates (focus seconds) don't hammer disk. */
function persist(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void saveProductivity(state), 800);
}

/** Persist immediately (use on important transitions like session complete). */
export function flush(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = undefined;
  void saveProductivity(state);
}

/** If the stored day is stale, reset the per-day counters to today. */
function rollDayIfNeeded(): void {
  const today = todayStr();
  if (state.stats.day !== today) {
    state.stats.day = today;
    state.stats.focus_seconds_today = 0;
    state.stats.sessions_today = 0;
    // Streak is left intact here; it's reconciled when the next session
    // completes (a gap day will reset it then).
  }
}

/** Add focus time as it accrues (called each tick while focusing). */
export function addFocusSeconds(seconds: number): void {
  rollDayIfNeeded();
  state.stats.focus_seconds_today += seconds;
  // Learn productive hours: bucket the focus time by hour-of-day.
  const hour = new Date().getHours();
  if (!Array.isArray(state.profile.hour_focus) || state.profile.hour_focus.length !== 24) {
    state.profile.hour_focus = new Array(24).fill(0);
  }
  state.profile.hour_focus[hour] += seconds;
  persist();
}

export interface SessionResult {
  streak: number;
  xpGained: number;
  level: number;
  /** True when this session pushed the cat up a level. */
  leveledUp: boolean;
}

/**
 * Record one completed focus session: bump the session count + streak, award
 * XP (one point per focus minute), and report whether the cat leveled up so
 * the caller can celebrate + unlock skins.
 */
export function recordSessionComplete(): SessionResult {
  rollDayIfNeeded();
  const today = state.stats.day;
  state.stats.sessions_today += 1;

  const last = state.stats.last_active_day;
  if (last === today) {
    // Already counted today — streak unchanged.
  } else if (last === yesterdayOf(today)) {
    state.stats.streak_days += 1;
  } else {
    // First session ever, or a gap broke the streak — start fresh at 1.
    state.stats.streak_days = 1;
  }
  state.stats.last_active_day = today;

  // XP = the session's focus length in minutes (longer focus → more reward).
  const prevLevel = levelForXp(state.stats.xp);
  const xpGained = Math.max(1, state.settings.focus_min);
  state.stats.xp += xpGained;
  const level = levelForXp(state.stats.xp);

  flush();
  return { streak: state.stats.streak_days, xpGained, level, leveledUp: level > prevLevel };
}

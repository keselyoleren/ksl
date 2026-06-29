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

import { emit } from "@tauri-apps/api/event";
import {
  type ProductivityState,
  type DayStat,
  HISTORY_DAYS,
  defaultState,
  loadProductivity,
  saveProductivity,
  todayStr,
  yesterdayOf,
} from "./productivity";
import { levelForXp } from "./progress";
import { resetRecurring } from "./todos";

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

/**
 * Persist immediately (use on important transitions like session complete) and
 * broadcast so other windows (Statistik dashboard, Settings) refresh live. The
 * widget owns the live state, so this only fires on meaningful changes — never
 * from the per-second focus persist — keeping the reload churn low.
 */
export function flush(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = undefined;
  void saveProductivity(state);
  void emit("productivity-updated");
}

/** Upsert a finished day's totals into the rolling history (deduped by date, capped). */
function recordDay(day: DayStat): void {
  if (!day.focus_seconds && !day.sessions && !day.completed_todos) return; // skip empty days
  const i = state.history.findIndex((d) => d.date === day.date);
  if (i >= 0) state.history[i] = day;
  else state.history.push(day);
  state.history = state.history.slice(-HISTORY_DAYS);
}

/** If the stored day is stale, archive it into history then reset the counters. */
function rollDayIfNeeded(): void {
  const today = todayStr();
  if (state.stats.day !== today) {
    // Bank the finishing day before its counters are cleared.
    recordDay({
      date: state.stats.day,
      focus_seconds: state.stats.focus_seconds_today,
      sessions: state.stats.sessions_today,
      completed_todos: state.stats.completed_today,
      apps: { ...(state.app_today || {}) },
    });
    state.stats.day = today;
    state.stats.focus_seconds_today = 0;
    state.stats.sessions_today = 0;
    state.stats.completed_today = 0;
    state.app_today = {};
    // Recurring to-dos start fresh for the new day/week.
    resetRecurring(state.todos);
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
  state.stats.sessions_total += 1;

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

/**
 * Accrue one focus second against the current foreground app (called each
 * focusing tick when activity tracking is on and an app name is known). The
 * caller gates on the setting; this just buckets the time by app name.
 */
export function recordAppSecond(name: string): void {
  if (!name) return;
  rollDayIfNeeded();
  if (!state.app_today) state.app_today = {};
  state.app_today[name] = (state.app_today[name] || 0) + 1;
  persist();
}

/**
 * Accrue focus time against the active to-do (called each focusing tick when a
 * task is selected). No-ops if the id no longer exists (e.g. deleted mid-focus).
 */
export function addTaskFocusSeconds(id: string, seconds: number): void {
  const todo = state.todos.find((t) => t.id === id);
  if (!todo) return;
  todo.focus_seconds = (todo.focus_seconds || 0) + seconds;
  persist();
}

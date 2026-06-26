/**
 * productivity.ts
 * ---------------
 * Shared types + persistence for the "smart pet" productivity features
 * (Pomodoro, health reminders, stats/streak, to-dos).
 *
 * This is the single source of truth for the shape that mirrors the Rust
 * `ProductivityState` (serde => snake_case). Both the widget (`main.ts`) and
 * the settings window (`settings.ts`) import from here instead of re-declaring
 * the interface, and both load/save through the same two backend commands.
 */

import { invoke } from "@tauri-apps/api/core";

/** Pomodoro / health-reminder durations. Mirrors Rust `ProductivitySettings`. */
export interface ProductivitySettings {
  focus_min: number;
  short_break_min: number;
  long_break_min: number;
  sessions_before_long: number;
  health_reminders: boolean;
  water_interval_min: number;
  eye_2020_enabled: boolean;
  chatter: boolean;
  daily_summary: boolean;
  summary_hour: number;
  smart_suggestions: boolean;
}

/** Accumulated stats. Mirrors Rust `ProductivityStats`. */
export interface ProductivityStats {
  /** Calendar day (`YYYY-MM-DD`) the daily counters below belong to. */
  day: string;
  focus_seconds_today: number;
  sessions_today: number;
  streak_days: number;
  /** Last day the user completed at least one focus session. */
  last_active_day: string;
  /** Last day the evening summary / streak nudge fired (once-per-day gate). */
  last_summary_day: string;
  /** Lifetime XP; the cat's level is derived from this. */
  xp: number;
}

/** A single to-do item. Mirrors Rust `TodoItem`. */
export interface TodoItem {
  id: string;
  text: string;
  done: boolean;
}

/** What the cat has learned about the user. Mirrors Rust `ProfileData`. */
export interface ProfileData {
  /** 24-slot histogram of focus seconds per hour-of-day. */
  hour_focus: number[];
  /** Durable notes gathered from chat (deduped, capped). */
  facts: string[];
}

/** Mirrors the Rust `ProductivityState` struct. */
export interface ProductivityState {
  settings: ProductivitySettings;
  stats: ProductivityStats;
  todos: TodoItem[];
  profile: ProfileData;
}

/** Defaults that match the Rust `Default` impls (classic 25/5/15). */
export const DEFAULT_SETTINGS: ProductivitySettings = {
  focus_min: 25,
  short_break_min: 5,
  long_break_min: 15,
  sessions_before_long: 4,
  health_reminders: true,
  water_interval_min: 30,
  eye_2020_enabled: true,
  chatter: true,
  daily_summary: true,
  summary_hour: 18,
  smart_suggestions: true,
};

export function defaultState(): ProductivityState {
  return {
    settings: { ...DEFAULT_SETTINGS },
    stats: {
      day: todayStr(),
      focus_seconds_today: 0,
      sessions_today: 0,
      streak_days: 0,
      last_active_day: "",
      last_summary_day: "",
      xp: 0,
    },
    todos: [],
    profile: { hour_focus: new Array(24).fill(0), facts: [] },
  };
}

/** Human-readable duration from seconds: "0m", "45m", "2j 15m". */
export function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}j ${mins % 60}m`;
}

// ------------------------------------------------------------------ //
// Date helpers (local calendar day, used for daily reset + streak)
// ------------------------------------------------------------------ //

/** Local `YYYY-MM-DD` for a given date (defaults to now). */
export function todayStr(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Local `YYYY-MM-DD` for the day before `day`. */
export function yesterdayOf(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(y, (m ?? 1) - 1, d ?? 1);
  date.setDate(date.getDate() - 1);
  return todayStr(date);
}

// ------------------------------------------------------------------ //
// Persistence (mirrors get_config / save_config in main.ts)
// ------------------------------------------------------------------ //

/** Load the saved state, falling back to sane defaults on any error. */
export async function loadProductivity(): Promise<ProductivityState> {
  try {
    const state = await invoke<ProductivityState>("get_productivity");
    // Backfill any missing nested pieces (older/partial files).
    return {
      settings: { ...DEFAULT_SETTINGS, ...state.settings },
      stats: { ...defaultState().stats, ...state.stats },
      todos: Array.isArray(state.todos) ? state.todos : [],
      profile: normalizeProfile(state.profile),
    };
  } catch (e) {
    console.error("loadProductivity failed; using defaults", e);
    return defaultState();
  }
}

/** Ensure the profile has a 24-slot hour histogram + a facts array. */
function normalizeProfile(p: ProfileData | undefined): ProfileData {
  const hours = new Array(24).fill(0);
  const src = p?.hour_focus;
  if (Array.isArray(src)) {
    for (let i = 0; i < 24; i++) hours[i] = Number(src[i]) || 0;
  }
  return { hour_focus: hours, facts: Array.isArray(p?.facts) ? p!.facts : [] };
}

export async function saveProductivity(state: ProductivityState): Promise<void> {
  try {
    await invoke("save_productivity", { state });
  } catch (e) {
    console.error("saveProductivity failed", e);
  }
}

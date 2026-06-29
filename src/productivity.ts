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
  /** Master switch for synthesized focus audio (ambience + chimes). */
  sound_enabled: boolean;
  /** Ambient sound played while focusing. */
  ambient_kind: AmbientKind;
  /** Audio output volume, 0..1. */
  volume: number;
  /** Short transition chimes on phase changes. */
  chimes_enabled: boolean;
  /** Quiet hours: mute proactive chatter + push notifications in a daily window. */
  quiet_hours_enabled: boolean;
  /** Quiet-hours start hour (local 0-23); wrap-around supported (start > end). */
  quiet_start_hour: number;
  /** Quiet-hours end hour (local 0-23, exclusive). */
  quiet_end_hour: number;
  /** Focus mode: while a focus session runs, mute proactive chatter/nudges. */
  focus_mode: boolean;
  /** Daily focus-session target (0 = disabled). */
  daily_goal_sessions: number;
  /** Auto-pause a focus session when the user is away (keeps stats honest). */
  afk_pause_enabled: boolean;
  /** Minutes of no keyboard/mouse activity before a focus session auto-pauses. */
  afk_timeout_min: number;
  /** Opt-in: record the foreground app (name only) during focus sessions. */
  activity_tracking: boolean;
}

/** Ambient focus-sound kind (mirrors the Rust `ambient_kind` string). */
export type AmbientKind = "none" | "rain" | "brown" | "tones";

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
  /** To-dos marked done today (per-day counter, rolls over with `day`). */
  completed_today: number;
  /** Lifetime focus sessions completed (drives achievements). */
  sessions_total: number;
  /** Lifetime to-dos completed (drives achievements). */
  tasks_done_total: number;
}

/** How a to-do repeats; recurring items auto-uncheck on rollover. */
export type TodoRecurrence = "none" | "daily" | "weekly";

/** A single to-do item. Mirrors Rust `TodoItem`. */
export interface TodoItem {
  id: string;
  text: string;
  done: boolean;
  /** Focus time accrued while this was the active task. */
  focus_seconds: number;
  /** Recurrence: recurring items auto-uncheck on day/week rollover. */
  recurrence: TodoRecurrence;
}

/** One finished day's totals; rolling history for the dashboard. Mirrors Rust `DayStat`. */
export interface DayStat {
  date: string;
  focus_seconds: number;
  sessions: number;
  completed_todos: number;
  /** Focus seconds per foreground app that day (app name -> seconds). */
  apps: Record<string, number>;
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
  /** Rolling per-day history (capped at HISTORY_DAYS) for the dashboard. */
  history: DayStat[];
  /** Ids of unlocked achievements (once-only gate). */
  achievements: string[];
  /** Live "today" focus seconds per foreground app; reset on day rollover. */
  app_today: Record<string, number>;
}

/** How many days of per-day history we keep. */
export const HISTORY_DAYS = 90;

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
  sound_enabled: false,
  ambient_kind: "none",
  volume: 0.5,
  chimes_enabled: true,
  quiet_hours_enabled: false,
  quiet_start_hour: 22,
  quiet_end_hour: 8,
  focus_mode: false,
  daily_goal_sessions: 0,
  afk_pause_enabled: true,
  afk_timeout_min: 3,
  activity_tracking: false,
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
      completed_today: 0,
      sessions_total: 0,
      tasks_done_total: 0,
    },
    todos: [],
    profile: { hour_focus: new Array(24).fill(0), facts: [] },
    history: [],
    achievements: [],
    app_today: {},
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
      todos: Array.isArray(state.todos)
        ? state.todos.map((t) => ({
            ...t,
            focus_seconds: Number(t.focus_seconds) || 0,
            recurrence: (t.recurrence as TodoRecurrence) || "none",
          }))
        : [],
      profile: normalizeProfile(state.profile),
      history: Array.isArray(state.history)
        ? state.history.map((d) => ({ ...d, apps: asAppMap(d.apps) }))
        : [],
      achievements: Array.isArray(state.achievements) ? state.achievements : [],
      app_today: asAppMap(state.app_today),
    };
  } catch (e) {
    console.error("loadProductivity failed; using defaults", e);
    return defaultState();
  }
}

/** Coerce a persisted value into a plain {app: seconds} map (older/missing files). */
function asAppMap(v: unknown): Record<string, number> {
  if (!v || typeof v !== "object") return {};
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v as Record<string, unknown>)) {
    const secs = Number(n);
    if (k && Number.isFinite(secs) && secs > 0) out[k] = secs;
  }
  return out;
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

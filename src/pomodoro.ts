/**
 * pomodoro.ts
 * -----------
 * Pure Pomodoro state machine (no DOM, no IPC). It's *deadline-based*: it
 * stores the wall-clock time a phase should end and compares against
 * `Date.now()` on each tick, so it stays accurate even if the webview throttles
 * the 1s interval (the same trick the mood machine + the Rust release-debounce
 * use).
 *
 * The widget (`main.ts`) drives it (`tick()` once a second), reads durations
 * from the shared productivity settings, and reacts to the two callbacks
 * (`onTick` / `onPhaseChange`) to update the overlay, speech bubble, stats and
 * notifications — keeping all side effects out of this module.
 */

import type { ProductivitySettings } from "./productivity";

export type Phase = "idle" | "focus" | "short_break" | "long_break";

export interface PomodoroCallbacks {
  /** Fired every tick while active. `remainingMs` is for the current phase. */
  onTick(remainingMs: number, phase: Phase, paused: boolean): void;
  /** Fired when the phase changes (including idle<->active transitions). */
  onPhaseChange(next: Phase, prev: Phase): void;
  /**
   * Fired whenever the persisted state changes (start / pause / stop / phase
   * advance), so the host can snapshot it to disk for crash/restart recovery.
   */
  onPersist?(snapshot: PomodoroSnapshot): void;
}

/**
 * A serializable picture of the machine, for surviving a restart. `deadline` is
 * absolute epoch ms (0 when idle) — the resume logic compares it against the
 * wall clock to tell a still-running phase from one that elapsed while shut.
 */
export interface PomodoroSnapshot {
  phase: Phase;
  deadline: number;
  paused: boolean;
  pausedRemaining: number;
  completed: number;
  /** Id of the to-do being focused on (`""` = none). */
  activeTaskId: string;
}

let getSettings: () => ProductivitySettings;
let cb: PomodoroCallbacks;

let phase: Phase = "idle";
/** Epoch ms when the current phase ends (only meaningful when active). */
let deadline = 0;
/** While paused, the frozen remaining ms; otherwise undefined. */
let pausedRemaining: number | undefined;
/** Focus sessions completed this run — drives the long-break cadence. */
let completed = 0;
/** To-do being focused on this session (carries across focus/break cycles). */
let activeTaskId: string | undefined;

export function initPomodoro(
  settingsGetter: () => ProductivitySettings,
  callbacks: PomodoroCallbacks,
): void {
  getSettings = settingsGetter;
  cb = callbacks;
}

// ------------------------------------------------------------------ //
// Queries
// ------------------------------------------------------------------ //

export function getPhase(): Phase {
  return phase;
}

export function isActive(): boolean {
  return phase !== "idle";
}

export function isPaused(): boolean {
  return pausedRemaining !== undefined;
}

/** Whether we're in a focus phase right now (used for stats + reminders). */
export function isFocusing(): boolean {
  return phase === "focus" && !isPaused();
}

/** Id of the to-do being focused on, or undefined when none is set. */
export function getActiveTaskId(): string | undefined {
  return activeTaskId;
}

/** Set/clear the active task without restarting the session. */
export function setActiveTask(id: string | undefined): void {
  activeTaskId = id || undefined;
  cb?.onPersist?.(serialize());
}

/** Remaining ms in the current phase (0 when idle). */
export function remainingMs(now = Date.now()): number {
  if (phase === "idle") return 0;
  if (pausedRemaining !== undefined) return pausedRemaining;
  return Math.max(0, deadline - now);
}

// ------------------------------------------------------------------ //
// Transitions
// ------------------------------------------------------------------ //

function minutesFor(p: Phase): number {
  const s = getSettings();
  switch (p) {
    case "focus":
      return s.focus_min;
    case "short_break":
      return s.short_break_min;
    case "long_break":
      return s.long_break_min;
    default:
      return 0;
  }
}

/** Enter `next`, arming its deadline from the current settings. */
function enter(next: Phase, now = Date.now()): void {
  const prev = phase;
  phase = next;
  pausedRemaining = undefined;
  deadline = next === "idle" ? 0 : now + minutesFor(next) * 60_000;
  // Returning to idle ends the session, so the active task is cleared too.
  if (next === "idle") activeTaskId = undefined;
  cb.onPhaseChange(next, prev);
  cb.onPersist?.(serialize());
}

/** Snapshot the current state for persistence. */
export function serialize(): PomodoroSnapshot {
  return {
    phase,
    deadline,
    paused: pausedRemaining !== undefined,
    pausedRemaining: pausedRemaining ?? 0,
    completed,
    activeTaskId: activeTaskId ?? "",
  };
}

/**
 * Re-hydrate from a saved snapshot on startup, WITHOUT firing `onPhaseChange`
 * (so no session is "completed" and no stats are credited as a side effect).
 * The caller paints the overlay on the next regular `tick()`.
 *
 *   - paused          -> restored as paused (a paused phase has no live
 *                        deadline, so any elapsed wall-clock is irrelevant).
 *   - still running   -> resumed with its original deadline.
 *   - deadline passed  -> the phase elapsed while the app was closed; reset to
 *     while shut          idle rather than fast-forward + credit time the user
 *                         never actually spent focusing.
 *
 * Returns what happened so the host can greet the user appropriately.
 */
export function restore(snap: PomodoroSnapshot, now = Date.now()): "resumed" | "expired" | "idle" {
  if (!snap || snap.phase === "idle") return "idle";
  completed = snap.completed || 0;
  activeTaskId = snap.activeTaskId || undefined;

  if (snap.paused) {
    phase = snap.phase;
    pausedRemaining = Math.max(0, snap.pausedRemaining);
    deadline = 0;
    return "resumed";
  }

  if (snap.deadline > now) {
    phase = snap.phase;
    pausedRemaining = undefined;
    deadline = snap.deadline;
    return "resumed";
  }

  // Elapsed while the app was shut — drop it (honest stats over convenience).
  phase = "idle";
  pausedRemaining = undefined;
  deadline = 0;
  completed = 0;
  activeTaskId = undefined;
  return "expired";
}

/** Start a fresh focus session (from idle), optionally bound to a to-do. */
export function start(taskId?: string): void {
  if (phase !== "idle") return;
  completed = 0;
  activeTaskId = taskId || undefined;
  enter("focus");
}

/** Toggle pause/resume for the active phase. */
export function togglePause(now = Date.now()): void {
  if (phase === "idle") return;
  if (pausedRemaining === undefined) {
    pausedRemaining = Math.max(0, deadline - now);
  } else {
    deadline = now + pausedRemaining;
    pausedRemaining = undefined;
  }
  cb.onPersist?.(serialize());
}

/** Stop everything and return to idle. */
export function stop(): void {
  if (phase === "idle") return;
  completed = 0;
  enter("idle");
}

/**
 * Advance the machine when the current phase's deadline passes:
 *   focus -> short/long break (every Nth session is a long break)
 *   break -> focus (auto-continue the cycle)
 */
function advance(now: number): void {
  if (phase === "focus") {
    completed += 1;
    const { sessions_before_long } = getSettings();
    const long = sessions_before_long > 0 && completed % sessions_before_long === 0;
    enter(long ? "long_break" : "short_break", now);
  } else {
    // A break ended — roll straight into the next focus session.
    enter("focus", now);
  }
}

/** Call once a second from the widget's master interval. */
export function tick(now = Date.now()): void {
  if (phase === "idle") return;
  if (pausedRemaining === undefined && now >= deadline) {
    advance(now);
  }
  cb.onTick(remainingMs(now), phase, isPaused());
}

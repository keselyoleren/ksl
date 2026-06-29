/**
 * main.ts
 * -------
 * Wires the cat sprite to the Rust backend:
 *   - listens for global "key-down" / "key-up" events and swaps the sprite
 *   - scroll-to-resize (delegates the actual window resize to Rust)
 *   - right-click context menu to swap / reset skins and quit
 *   - loads & persists config (custom skin paths + last size)
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { catStyleById, stylesUnlockedAt, type CatStyle } from "./catStyles";
import {
  initPomodoro,
  tick as pomodoroTick,
  start as pomodoroStart,
  togglePause as pomodoroTogglePause,
  stop as pomodoroStop,
  isActive as pomodoroActive,
  isFocusing,
  getActiveTaskId,
  setActiveTask,
  restore as pomodoroRestore,
  serialize as pomodoroSerialize,
  getPhase as pomodoroPhase,
  remainingMs as pomodoroRemaining,
  isPaused as pomodoroIsPaused,
  type Phase,
  type PomodoroSnapshot,
} from "./pomodoro";
import {
  initStats,
  getState,
  setState,
  addFocusSeconds,
  addTaskFocusSeconds,
  recordAppSecond,
  recordSessionComplete,
  flush,
} from "./stats";
import { loadProductivity, todayStr } from "./productivity";
import { evaluate as evalAchievements, achievementById, type AchieveCtx } from "./achievements";
import { initSpeech, say } from "./speech";
import { notify } from "./notify";
import { initReminders, tickReminders, type ReminderKind } from "./reminders";
import { isQuietHours, proactiveBlocked } from "./quiet";
import * as audio from "./audio";
import * as dialog from "./dialog";
import { register } from "@tauri-apps/plugin-global-shortcut";
import { checkForUpdates } from "./updater";

/**
 * Global hotkeys: one accelerator per action, registered from anywhere on the
 * system. Each is routed through `handleMenuAction` — the same path the
 * right-click menu and tray use — so there's a single source of truth. The
 * single-key letter (the part after `Alt+`) is reused for the menu hint label.
 */
const HOTKEYS: { key: string; action: string }[] = [
  { key: "F", action: "pomodoro-toggle" }, // Mulai / Jeda
  { key: "S", action: "pomodoro-stop" }, //   Stop
  { key: "R", action: "summary" }, //         Ringkasan
  { key: "D", action: "stats" }, //           Statistik (Dashboard)
  { key: "C", action: "chat" }, //            Ngobrol
  { key: "G", action: "settings" }, //        Pengaturan
  { key: "E", action: "pet" }, //             Elus
  { key: "M", action: "feed" }, //            Kasih makan
];

async function registerHotkeys(): Promise<void> {
  for (const { key, action } of HOTKEYS) {
    try {
      await register(`CommandOrControl+Alt+${key}`, (e) => {
        if (e.state !== "Pressed") return; // ignore the key-up half
        void handleMenuAction(action);
      });
    } catch (err) {
      // A taken combo / missing permission shouldn't break the widget, and one
      // failed accelerator must not block the rest — hence the per-key try.
      console.error("global hotkey registration failed", key, err);
    }
  }
}

/** Mirrors the Rust `PetConfig` struct (serde => snake_case keys). */
interface PetConfig {
  preset: string | null;
  /** User-chosen pet name (greetings/menu/tray/AI persona); empty = generic. */
  name: string | null;
  scale: number | null;
  /** Last window top-left (physical px) so the cat reappears where it was left. */
  pos_x: number | null;
  pos_y: number | null;
}

/** The pet's display name, or `undefined` when unset (trimmed). */
function petName(): string | undefined {
  return config.name?.trim() || undefined;
}

/** Current sound settings as the audio module's config shape. */
function soundCfg(): audio.SoundConfig {
  const s = getState().settings;
  return { enabled: s.sound_enabled, kind: s.ambient_kind, volume: s.volume, chimes: s.chimes_enabled };
}

/** Mirrors the Rust `SessionSnapshot` struct (serde => snake_case keys). */
interface RustSession {
  phase: string;
  deadline_ms: number;
  paused: boolean;
  paused_remaining_ms: number;
  completed: number;
  active_task_id: string;
}

const pet = document.getElementById("pet") as HTMLImageElement;
const eyes = document.getElementById("eyes") as HTMLDivElement;
const stage = document.getElementById("stage") as HTMLDivElement;
const cat = document.getElementById("cat") as HTMLDivElement;
const zzz = document.getElementById("zzz") as HTMLDivElement;
const sweat = document.getElementById("sweat") as HTMLDivElement;
const food = document.getElementById("food") as HTMLDivElement;
const timer = document.getElementById("timer") as HTMLDivElement;
const timerText = document.getElementById("timerText") as HTMLSpanElement;
const appWindow = getCurrentWindow();

// Seed from the default style (Bongo Cat) so the first paint is correct even
// before the saved config loads.
const defaults = catStyleById(null).skins();

let config: PetConfig = { preset: null, name: null, scale: null, pos_x: null, pos_y: null };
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

/** Pupils overlay any `tracksEyes` style. */
function shouldOverlayEyes(): boolean {
  return catStyleById(config.preset).tracksEyes;
}

function updateEyesVisibility(): void {
  eyes.hidden = !shouldOverlayEyes();
}

// ------------------------------------------------------------------ //
// Skin resolution
// ------------------------------------------------------------------ //

/** Recompute the active idle/typing sources from the current config. */
function resolveSkins(): void {
  // The chosen style provides every frame.
  const style = catStyleById(config.preset);
  const styleSkins = style.skins();
  idleSrc = styleSkins.idle;
  typingFrames = styleSkins.typing;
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
/** True while a focus session is auto-paused because the user stepped away. */
let afkPaused = false;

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
  // If we auto-paused the session because the user left, resume now they're back.
  if (afkPaused) {
    afkPaused = false;
    if (pomodoroPhase() === "focus" && pomodoroIsPaused()) {
      pomodoroTogglePause();
      say(dialog.afkResume());
    }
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
  maybeSuggestFocus(now);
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
  // A focusing cat stays awake on duty — never doze mid-session.
  if (!sleepy && !isFocusing() && now - lastActivity >= SLEEP_AFTER) {
    sleepy = true;
    tired = false; // a dozing cat isn't "tired", it's out cold
    changed = true;
  }
  if (changed) applyMoods();
}

/**
 * Keep focus stats honest: if the user goes idle (no key/mouse) past the
 * configured threshold during an active focus phase, auto-pause the session so
 * the away time isn't credited. `registerActivity` auto-resumes on their return.
 */
function afkTick(): void {
  const s = getState().settings;
  if (!s.afk_pause_enabled || afkPaused) return;
  // Only a *running* focus phase can go AFK (isFocusing is false once paused).
  if (!isFocusing()) return;
  if (Date.now() - lastActivity < s.afk_timeout_min * 60_000) return;
  pomodoroTogglePause();
  afkPaused = true;
  const line = dialog.afkPause();
  say(line);
  pushNotify("Sesi dijeda — kamu lagi pergi?", line);
}

// ------------------------------------------------------------------ //
// Activity tracking — record which app is foreground *during focus* so the
// dashboard can show a per-app time breakdown. The Rust worker only inspects
// the foreground app while we tell it to (focus session + opt-in), so the
// gate below is flipped on each phase change / settings reload.
// ------------------------------------------------------------------ //

/** Name of the current foreground app (from the backend `active-app` event). */
let currentApp = "";

/**
 * Turn the backend's app sampler on only when the user opted in *and* a focus
 * session is the active phase (it stays on through an AFK pause — still "in" the
 * session — and off during breaks/idle). No native inspection happens otherwise.
 */
function syncActivityTracking(): void {
  const on = getState().settings.activity_tracking && pomodoroPhase() === "focus";
  invoke("set_activity_tracking", { enabled: on }).catch((e) =>
    console.error("set_activity_tracking failed", e),
  );
}

// ------------------------------------------------------------------ //
// Pomodoro — the productivity heart. The state machine lives in
// pomodoro.ts; here we just reflect it onto the countdown overlay and feed
// the focus stats. (Speech/notifications are wired in init().)
// ------------------------------------------------------------------ //

/** ms -> "MM:SS" (rounding up so the last second shows 00:01, not 00:00). */
function fmtClock(ms: number): string {
  const total = Math.ceil(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function isBreak(phase: Phase): boolean {
  return phase === "short_break" || phase === "long_break";
}

/** Streak (days) at which the cat takes on a lasting cheerful glow. */
const STREAK_CHEERFUL_MIN = 3;

let happyTimer: number | undefined;
/** Brief celebratory hop, e.g. when a focus session completes. */
function celebrate(): void {
  stage.classList.add("happy");
  if (happyTimer) clearTimeout(happyTimer);
  happyTimer = window.setTimeout(() => stage.classList.remove("happy"), 1300);
}

/** React to the user petting the cat: happy hop + purr + a cute line. */
function petTheCat(): void {
  celebrate();
  registerActivity();
  audio.purr();
  if (getState().settings.chatter) say(dialog.petReaction());
}

let foodTimer: number | undefined;
/**
 * React to the user feeding the cat: a treat drops in, hearts float up, the
 * cat does a happy hop + munch sound and says a delighted line. The #food
 * overlay's CSS animations run for ~1.3s, so we re-arm them by toggling the
 * `hidden` attribute (with a reflow) in case feed is triggered again quickly.
 */
function feedTheCat(): void {
  // Restart the food animation cleanly even on a rapid second feed.
  food.hidden = true;
  void food.offsetWidth; // force reflow so re-adding the element replays the CSS
  food.hidden = false;
  if (foodTimer) clearTimeout(foodTimer);
  foodTimer = window.setTimeout(() => (food.hidden = true), 1400);

  celebrate();
  registerActivity();
  audio.nom();
  if (getState().settings.chatter) say(dialog.feedReaction());
}

/** Reflect the running streak as a lasting "cheerful" vibe on the cat. */
function applyPetVibe(): void {
  stage.classList.toggle("cheerful", getState().stats.streak_days >= STREAK_CHEERFUL_MIN);
}

/** Paint the countdown badge for the current phase / remaining time. */
function renderTimer(remainingMs: number, phase: Phase, paused: boolean): void {
  if (phase === "idle") {
    timer.hidden = true;
    return;
  }
  timer.hidden = false;
  timer.classList.toggle("break", isBreak(phase));
  timer.classList.toggle("paused", paused);
  timerText.textContent = fmtClock(remainingMs);
}

/**
 * React to a Pomodoro phase change: bank stats, then let the cat speak +
 * fire a native notification. Kept here (not in pomodoro.ts) so all side
 * effects live with the DOM/IPC.
 */
/** Whether the cat may speak proactively right now (quiet hours / focus mode). */
function proactiveOK(): boolean {
  return !proactiveBlocked(getState().settings, isFocusing());
}

/** Fire a push notification unless we're in quiet hours (DND). */
function pushNotify(title: string, body: string): void {
  if (isQuietHours(getState().settings)) return;
  void notify(title, body);
}

/** Text of the to-do currently being focused on, or undefined. */
function activeTaskText(): string | undefined {
  const id = getActiveTaskId();
  if (!id) return undefined;
  return getState().todos.find((t) => t.id === id)?.text;
}

function announcePhase(next: Phase, prev: Phase): void {
  // Idle -> focus: a fresh session starts.
  if (prev === "idle" && next === "focus") {
    audio.chimeFocus();
    const task = activeTaskText();
    say(task ? dialog.focusStartTask(task) : dialog.focusStart());
    // Let the user know the cat will hush itself for the duration.
    if (getState().settings.focus_mode) say(dialog.focusModeOn());
    return;
  }
  // Any -> idle: the user stopped the cycle.
  if (next === "idle") {
    say("Oke, istirahat dulu ya 🐾");
    return;
  }
  // Focus -> break: a focus block finished. Bank it, celebrate the streak.
  if (prev === "focus" && isBreak(next)) {
    const result = recordSessionComplete();
    audio.chimeDone();
    celebrate();
    applyPetVibe();
    const task = activeTaskText();
    const body = task ? dialog.taskFocusDone(task) : dialog.sessionDone(next === "long_break");
    say(body);
    pushNotify("Sesi fokus selesai! 🎉", body);
    // Leveling up trumps a streak shout — and may unlock new skins.
    if (result.leveledUp) {
      const unlocked = stylesUnlockedAt(result.level).map((s) => s.name);
      const msg = dialog.levelUp(result.level, unlocked);
      say(msg);
      pushNotify(`Level ${result.level}! ⭐`, msg);
    } else if (result.streak >= 2 && result.streak % 3 === 0) {
      say(dialog.streakMilestone(result.streak));
    }
    // Daily session target just met (fires once: exact equality).
    const goal = getState().settings.daily_goal_sessions;
    if (goal > 0 && getState().stats.sessions_today === goal) {
      const gm = dialog.goalReached(goal);
      say(gm);
      pushNotify("Target tercapai! 🎯", gm);
    }
    // Milestone badges (pass the hour so night-owl / early-bird can unlock).
    checkAchievements({ hour: new Date().getHours() });
    return;
  }
  // Break -> focus: the cycle auto-continues.
  if (isBreak(prev) && next === "focus") {
    audio.chimeFocus();
    const body = dialog.breakResume();
    say(body);
    pushNotify("Waktunya fokus", body);
  }
}

// ------------------------------------------------------------------ //
// Achievements — unlock badges as milestones are hit. Definitions +
// evaluation live in achievements.ts (pure); here we diff against the
// persisted set and celebrate only the newly-earned ones.
// ------------------------------------------------------------------ //

/**
 * Silently bring the persisted achievement set up to date with reality (no
 * speech/notification). Run once on launch so an upgrading user who already
 * meets several conditions (e.g. high level) doesn't get a notification storm —
 * real-time unlocks afterwards are celebrated by `checkAchievements`. Hour-based
 * badges (night owl / early bird) are excluded here (no `ctx.hour`), so they
 * can only unlock live at a session that actually happens at that hour.
 */
function seedAchievements(): void {
  const state = getState();
  const have = new Set(state.achievements);
  let added = false;
  for (const id of evalAchievements(state)) {
    if (!have.has(id)) {
      state.achievements.push(id);
      added = true;
    }
  }
  if (added) flush();
}

/** Diff earned achievements against the saved set; celebrate + persist new ones. */
function checkAchievements(ctx: AchieveCtx = {}): void {
  const state = getState();
  const have = new Set(state.achievements);
  let added = false;
  for (const id of evalAchievements(state, ctx)) {
    if (have.has(id)) continue;
    state.achievements.push(id);
    added = true;
    const a = achievementById(id);
    if (a) {
      const msg = dialog.achievementUnlocked(a.name, a.icon);
      say(msg);
      pushNotify("Lencana baru! 🏅", msg);
    }
  }
  if (added) flush();
}

/** Turn a fired health reminder into a speech bubble + notification. */
function announceReminder(kind: ReminderKind): void {
  // Quiet hours / focus mode hush the cat; the reminder counter already reset,
  // so this just drops the message (no pileup when DND lifts).
  if (!proactiveOK()) return;
  if (kind === "water") {
    const body = dialog.waterReminder();
    say(body);
    pushNotify("Pengingat sehat", body);
  } else {
    const body = dialog.eyeReminder();
    say(body);
    pushNotify("Aturan 20-20-20", body);
  }
}

// ------------------------------------------------------------------ //
// Smart nudges & daily summary — proactive "smarts" layered on top of the
// stats. Cheap checks run from the 1s interval, gated by once-a-day /
// cooldown flags so the cat stays helpful, not naggy.
// ------------------------------------------------------------------ //

/** Keystrokes within TYPING_WINDOW that mark a focused "burst". */
const SUGGEST_KEYS = 40;
/** Don't re-suggest starting a session more often than this. */
const SUGGEST_COOLDOWN = 10 * 60_000;
let lastSuggestAt = 0;
/** Late-night warning fires at most once per app run. */
let lateNightWarned = false;

/**
 * When the user is clearly typing hard but no session is running, offer to
 * start one. Called from `onKeystroke` (reuses the pruned `keystrokes` window).
 */
function maybeSuggestFocus(now: number): void {
  if (!getState().settings.smart_suggestions) return;
  if (!proactiveOK()) return;
  if (pomodoroActive()) return;
  if (keystrokes.length < SUGGEST_KEYS) return;
  if (now - lastSuggestAt < SUGGEST_COOLDOWN) return;
  lastSuggestAt = now;
  say(dialog.suggestFocus());
}

/**
 * Evening daily summary, streak-protection nudge, and a late-night health
 * warning. `last_summary_day` is the shared once-per-day gate for the two
 * evening messages (they're mutually exclusive: summary needs sessions today,
 * the nudge needs none) so the cat speaks at most once each evening.
 */
function smartTick(): void {
  if (!proactiveOK()) return;
  const { settings, stats } = getState();
  const today = todayStr();
  const isToday = stats.day === today;
  const sessionsToday = isToday ? stats.sessions_today : 0;
  const hour = new Date().getHours();
  const part = dialog.partOfDay();

  // Evening recap (once/day), only with something to report.
  if (
    settings.daily_summary &&
    hour >= settings.summary_hour &&
    sessionsToday > 0 &&
    stats.last_summary_day !== today
  ) {
    stats.last_summary_day = today;
    flush();
    const body = dialog.dailySummary(stats, petName(), settings.daily_goal_sessions);
    say(body);
    pushNotify("Ringkasan hari ini", body);
    return;
  }

  // Don't-break-the-streak nudge (evening, once/day, no session yet today).
  if (
    settings.smart_suggestions &&
    (part === "sore" || part === "malam") &&
    stats.streak_days > 0 &&
    stats.last_active_day !== today &&
    sessionsToday === 0 &&
    stats.last_summary_day !== today
  ) {
    stats.last_summary_day = today;
    flush();
    say(dialog.streakProtect(stats.streak_days));
    return;
  }

  // Late-night health warning — only if the user is actually active.
  if (
    settings.chatter &&
    part === "larut" &&
    !lateNightWarned &&
    Date.now() - lastActivity < 60_000
  ) {
    lateNightWarned = true;
    say(dialog.lateNight());
  }
}

/**
 * Wire the pure state machine to settings, the overlay, stats and moods, then
 * resume any session that was running when the app last closed. Returns the
 * resume outcome so the caller can greet the user about it.
 */
async function setupPomodoro(): Promise<"resumed" | "expired" | "idle"> {
  initReminders(() => getState().settings, announceReminder);
  initPomodoro(() => getState().settings, {
    onTick(remainingMs, phase, paused) {
      renderTimer(remainingMs, phase, paused);
      // Ambience follows the focus phase (covers start/break/pause/resume/stop).
      audio.setFocusActive(phase === "focus" && !paused);
      // Count focus time as it accrues (one tick == one second).
      if (phase === "focus" && !paused) {
        addFocusSeconds(1);
        // Also bank it against the active task, if one is selected.
        const tid = getActiveTaskId();
        if (tid) addTaskFocusSeconds(tid, 1);
        // And against the foreground app, if the user opted into tracking.
        if (getState().settings.activity_tracking && currentApp) recordAppSecond(currentApp);
      }
    },
    onPhaseChange(next, prev) {
      renderTimer(0, next, false);
      announcePhase(next, prev);
      // While focusing the cat must not doze off; treat it as activity.
      if (next === "focus") registerActivity();
      // Start/stop the foreground-app sampler with the focus phase.
      syncActivityTracking();
      applyMoods();
    },
    onPersist: persistSession,
  });

  // Resume a session interrupted by a quit/restart.
  let result: "resumed" | "expired" | "idle" = "idle";
  try {
    const snap = fromRustSession(await invoke<RustSession>("get_session"));
    result = pomodoroRestore(snap);
    if (result === "resumed") {
      // Paint the countdown straight away (don't wait for the next 1s tick).
      renderTimer(pomodoroRemaining(), pomodoroPhase(), pomodoroIsPaused());
      // A resumed focus is "active" — don't let the cat doze on launch.
      if (pomodoroPhase() === "focus") registerActivity();
    } else if (result === "expired") {
      // Clear the stale snapshot so it isn't offered again next launch.
      persistSession(pomodoroSerialize());
    }
  } catch (e) {
    console.error("session restore failed", e);
  }
  return result;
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
// Pomodoro session snapshot — persisted so an in-progress session survives a
// restart. Transitions are rare (start/pause/phase change/stop), so we save
// immediately rather than debounce: the snapshot is always durable on quit.
// ------------------------------------------------------------------ //

function toRustSession(s: PomodoroSnapshot): RustSession {
  return {
    phase: s.phase,
    deadline_ms: s.deadline,
    paused: s.paused,
    paused_remaining_ms: s.pausedRemaining,
    completed: s.completed,
    active_task_id: s.activeTaskId,
  };
}

function fromRustSession(s: RustSession): PomodoroSnapshot {
  return {
    phase: (s.phase || "idle") as Phase,
    deadline: s.deadline_ms || 0,
    paused: !!s.paused,
    pausedRemaining: s.paused_remaining_ms || 0,
    completed: s.completed || 0,
    activeTaskId: s.active_task_id || "",
  };
}

function persistSession(snapshot: PomodoroSnapshot): void {
  invoke("save_session", { snapshot: toRustSession(snapshot) }).catch((e) =>
    console.error("save_session failed", e),
  );
}

// ------------------------------------------------------------------ //
// Context menu
// ------------------------------------------------------------------ //

async function handleMenuAction(action: string): Promise<void> {
  // Task picker (menu reports the chosen to-do id as a prefixed action).
  if (action.startsWith("set-active-task:")) {
    const id = action.slice("set-active-task:".length);
    if (!pomodoroActive()) {
      // Start a session bound to the task; announcePhase speaks about it.
      pomodoroStart(id);
    } else {
      setActiveTask(id);
      const text = getState().todos.find((t) => t.id === id)?.text;
      if (text) say(`Oke, sekarang fokus ke "${text}" 🎯`);
    }
    return;
  }
  if (action === "clear-active-task") {
    setActiveTask(undefined);
    say("Tugas fokus dilepas 🐾");
    return;
  }
  switch (action) {
    case "settings":
      await invoke("open_settings").catch((e) => console.error("open_settings failed", e));
      break;
    case "stats":
      await invoke("open_stats").catch((e) => console.error("open_stats failed", e));
      break;
    case "chat":
      await invoke("open_chat").catch((e) => console.error("open_chat failed", e));
      break;
    case "pomodoro-toggle":
      // No session yet -> start one; otherwise toggle pause/resume.
      if (!pomodoroActive()) pomodoroStart();
      else pomodoroTogglePause();
      break;
    case "pomodoro-stop":
      pomodoroStop();
      break;
    case "pet":
      petTheCat();
      break;
    case "feed":
      feedTheCat();
      break;
    case "summary": {
      // On-demand recap. If the in-memory day is stale (app left open past
      // midnight with no activity), the figures are last known — show a fresh
      // "no sessions yet" line instead.
      const { stats, settings } = getState();
      const goal = settings.daily_goal_sessions;
      say(stats.day === todayStr() ? dialog.dailySummary(stats, petName(), goal) : dialog.dailySummary({ ...stats, focus_seconds_today: 0, sessions_today: 0 }, petName(), goal));
      break;
    }
    case "reset":
      config.preset = null; // back to the default cat (Mochi)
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

  // Load productivity state (Pomodoro settings, stats, to-dos) and wire the
  // timer to it. Settings changes are broadcast just like skin changes.
  initSpeech();
  await initStats();
  // Bring the badge set up to date silently (no storm on upgrade).
  seedAchievements();
  // Apply saved sound settings (audio stays silent until a webview gesture).
  audio.configureSound(soundCfg());
  const resume = await setupPomodoro();
  applyPetVibe();
  // If a focus session resumed on launch, start the app sampler to match.
  syncActivityTracking();
  void registerHotkeys();
  // A one-off contextual hello on launch (not on hot-reload spam: init runs
  // once per app load). Small delay so the bubble window has finished loading
  // its listener (events aren't buffered). If a session was resumed (or expired
  // while away), the cat mentions it right after the greeting.
  if (getState().settings.chatter) {
    window.setTimeout(() => {
      say(dialog.greeting(getState().stats, petName()));
      if (resume === "resumed") say("Lanjut fokus ya 🐾");
      else if (resume === "expired") say("Sesi fokus terakhir kelar pas aku tidur 😴");
    }, 1500);
  }

  // First run: if the OS still gates the global key hook (macOS Accessibility),
  // show a friendly onboarding window explaining why — and celebrate the moment
  // permission is granted, no relaunch needed.
  try {
    if (await invoke<boolean>("needs_accessibility")) {
      void invoke("open_onboarding").catch((e) => console.error("open_onboarding failed", e));
    }
  } catch (e) {
    console.error("needs_accessibility check failed", e);
  }
  await listen("accessibility-granted", () => {
    if (getState().settings.chatter) say("Yey, sekarang aku bisa lihat ketikanmu! 🐾");
  });

  // Self-update check, a few seconds after launch so it never competes with
  // first paint / the greeting. No-op in dev and on macOS (see updater.ts).
  window.setTimeout(() => void checkForUpdates(), 5000);
  await listen("productivity-updated", async () => {
    try {
      setState(await loadProductivity());
      applyPetVibe();
      // Live-apply any sound setting changes from the Settings window.
      audio.configureSound(soundCfg());
      // Pick up an activity-tracking toggle from the Settings window (turns the
      // backend sampler off mid-focus if the user just disabled it).
      syncActivityTracking();
      // Catch badges earned via the Settings window (e.g. completing tasks).
      // No hour context here, so time-of-day badges never mis-fire.
      checkAchievements();
    } catch (e) {
      console.error("productivity reload failed", e);
    }
  });

  // The whole cat leans toward the global cursor, and the generated-cat
  // pupils (which inherit --lx/--ly) track it too. Mouse movement also
  // counts as activity, so the cat won't fall asleep while in use.
  await listen<[number, number]>("look", (e) => {
    const [lx, ly] = e.payload;
    cat.style.setProperty("--lx", String(lx));
    cat.style.setProperty("--ly", String(ly));
    registerActivity();
  });

  // Foreground app changed (only emitted while the focus-time sampler is on).
  await listen<{ app: string }>("active-app", (e) => {
    currentApp = e.payload.app || "";
  });

  // Drive the tired/sleepy moods and the Pomodoro countdown once a second.
  applyMoods();
  window.setInterval(() => {
    afkTick();
    moodTick();
    pomodoroTick();
    tickReminders(isFocusing());
    smartTick();
  }, 1000);

  // Remember where the user drags the cat (physical px), so it reappears there
  // next launch. Reuses the debounced config save, so a drag won't hammer disk.
  void appWindow.onMoved(({ payload }) => {
    config.pos_x = payload.x;
    config.pos_y = payload.y;
    persistConfig();
  });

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

  // Pet the cat: a quick left tap (not a drag) triggers a happy reaction. The
  // whole stage is a drag region, so we distinguish a tap from a drag by time +
  // travel. The first pointerdown also unlocks the (suspended) AudioContext —
  // a webview gesture, which a global hotkey is not.
  let petStart: { t: number; x: number; y: number } | null = null;
  stage.addEventListener("pointerdown", (e) => {
    audio.ensureAudioReady();
    if (e.button !== 0) return; // ignore right/middle clicks
    petStart = { t: Date.now(), x: e.clientX, y: e.clientY };
  });
  stage.addEventListener("pointerup", (e) => {
    if (!petStart) return;
    const dt = Date.now() - petStart.t;
    const dist = Math.hypot(e.clientX - petStart.x, e.clientY - petStart.y);
    petStart = null;
    if (dt < 300 && dist < 5) petTheCat();
  });

  // Right-click opens the standalone, fixed-size menu window (menu.html);
  // it reports the chosen item back via the "menu-action" event below.
  //
  // Two triggers, debounced together: the standard `contextmenu` event AND a
  // right-button `pointerup`. On Windows (WebView2) the `contextmenu` event is
  // frequently swallowed by the OS drag handling over a `data-tauri-drag-region`
  // element (the whole #stage), so right-click never reached the backend — the
  // `pointerup` (button 2) path fires reliably there.
  let lastMenuOpen = 0;
  const openContextMenu = (): void => {
    const now = Date.now();
    if (now - lastMenuOpen < 250) return; // don't double-open from both triggers
    lastMenuOpen = now;
    invoke("open_context_menu").catch((err) => console.error("open_context_menu failed", err));
  };
  window.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    openContextMenu();
  });
  stage.addEventListener("pointerup", (e) => {
    if (e.button === 2) {
      e.preventDefault();
      openContextMenu();
    }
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

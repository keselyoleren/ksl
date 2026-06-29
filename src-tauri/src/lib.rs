//! Keselyoleren — Tauri backend.
//!
//! Responsibilities:
//!   * Global keyboard state polling via `device_query` (runs off the UI thread).
//!   * Debounced "typing" state machine -> emits `key-down` / `key-up`.
//!   * Window resize command (DPI-safe, logical pixels, clamped).
//!   * Load/save of the user's config (custom skin paths + last size).
//!   * Settings window + importing user-uploaded images into app data.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use device_query::{DeviceQuery, DeviceState, Keycode};
use serde::{Deserialize, Serialize};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, State, WebviewUrl,
    WebviewWindowBuilder, Window, WindowEvent,
};
use tauri_plugin_autostart::MacosLauncher;

/// Minimum / maximum widget edge length in logical pixels.
const MIN_SIZE: f64 = 100.0;
const MAX_SIZE: f64 = 600.0;

/// Global fallback pet name when the user hasn't set a custom one. Mirrors
/// `DEFAULT_PET_NAME` in `src/petName.ts`.
const DEFAULT_PET_NAME: &str = "Mochi";

/// Hold-delay so fast typists don't make the paws flicker (spec: 100–150ms).
const RELEASE_DEBOUNCE: Duration = Duration::from_millis(120);

/// How often we sample the global keyboard state (~60 Hz).
const POLL_INTERVAL: Duration = Duration::from_millis(16);

/// How often we sample the global cursor position for eye-tracking (~30 Hz).
const EYE_POLL_INTERVAL: Duration = Duration::from_millis(33);

/// How often we sample the foreground app while focus-time tracking is on.
/// Coarse on purpose: app switches are infrequent and we only need names.
const ACTIVITY_POLL_INTERVAL: Duration = Duration::from_secs(4);

// ---------------------------------------------------------------------- //
// Config persistence
// ---------------------------------------------------------------------- //

/// Serialized to `<app_config_dir>/config.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PetConfig {
    /// Chosen built-in cat style id (e.g. "mochi", "bongo"); `None` = default.
    /// `serde(default)` keeps configs written before this field was added
    /// loadable. (Older configs may also carry `idle_skin`/`typing_skin`; serde
    /// ignores those unknown fields.)
    #[serde(default)]
    preset: Option<String>,
    /// User-chosen pet name (used in greetings, the menu/tray, and the AI
    /// persona). `None`/empty falls back to the generic "Keselyoleren".
    #[serde(default)]
    name: Option<String>,
    /// Last widget edge length (logical px) so size persists across runs.
    scale: Option<f64>,
    /// Last window top-left in *physical* px so the cat reappears where the user
    /// last dragged it. `None` (e.g. on first run) falls back to centered.
    #[serde(default)]
    pos_x: Option<i32>,
    #[serde(default)]
    pos_y: Option<i32>,
}

/// Read the saved config (defaults on any error). Shared by the `get_config`
/// command and the startup position restore.
fn read_pet_config(app: &AppHandle) -> PetConfig {
    let Ok(path) = config_path(app) else {
        return PetConfig::default();
    };
    match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
        Err(_) => PetConfig::default(),
    }
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("resolve config dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("create config dir: {e}"))?;
    Ok(dir.join("config.json"))
}

#[tauri::command]
fn get_config(app: AppHandle) -> Result<PetConfig, String> {
    let path = config_path(&app)?;
    match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("parse config: {e}")),
        // Missing/unreadable config is fine on first launch — use defaults.
        Err(_) => Ok(PetConfig::default()),
    }
}

#[tauri::command]
fn save_config(app: AppHandle, config: PetConfig) -> Result<(), String> {
    let path = config_path(&app)?;
    let text = serde_json::to_string_pretty(&config).map_err(|e| format!("serialize config: {e}"))?;
    fs::write(&path, text).map_err(|e| format!("write config: {e}"))
}

// ---------------------------------------------------------------------- //
// Productivity state (Pomodoro settings, daily stats, to-do list)
// ---------------------------------------------------------------------- //

/// Pomodoro / health-reminder durations. Mirrored 1:1 by the TS interface.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct ProductivitySettings {
    focus_min: u32,
    short_break_min: u32,
    long_break_min: u32,
    /// Focus sessions completed before a long break is offered.
    sessions_before_long: u32,
    /// Master switch for the in-focus health nudges below.
    health_reminders: bool,
    /// "Drink water" cadence (minutes) while focusing.
    water_interval_min: u32,
    /// 20-20-20 eye-rest reminder (every 20 min, look 20ft away for 20s).
    eye_2020_enabled: bool,
    /// Contextual greetings + varied chatter (vs. terse, fixed lines).
    #[serde(default = "default_true")]
    chatter: bool,
    /// Evening daily summary (focus time / sessions / streak).
    #[serde(default = "default_true")]
    daily_summary: bool,
    /// Local hour (0-23) from which the daily summary may fire.
    #[serde(default = "default_summary_hour")]
    summary_hour: u32,
    /// Proactive nudges: suggest focusing on a typing burst, protect a streak.
    #[serde(default = "default_true")]
    smart_suggestions: bool,
    /// Master switch for synthesized focus audio (ambience + chimes).
    #[serde(default)]
    sound_enabled: bool,
    /// Ambient sound kind played while focusing: "none" | "rain" | "brown" | "tones".
    #[serde(default = "default_ambient_kind")]
    ambient_kind: String,
    /// Audio output volume, 0.0–1.0.
    #[serde(default = "default_volume")]
    volume: f32,
    /// Short transition chimes on focus-start / break-start / session-complete.
    #[serde(default = "default_true")]
    chimes_enabled: bool,
    /// Quiet hours: mute proactive chatter + push notifications in a daily window.
    #[serde(default)]
    quiet_hours_enabled: bool,
    /// Quiet-hours start hour (local 0-23). Wrap-around supported (start > end).
    #[serde(default = "default_quiet_start")]
    quiet_start_hour: u32,
    /// Quiet-hours end hour (local 0-23, exclusive).
    #[serde(default = "default_quiet_end")]
    quiet_end_hour: u32,
    /// Focus mode: while a focus session runs, mute proactive chatter/nudges.
    #[serde(default)]
    focus_mode: bool,
    /// Daily focus-session target (0 = disabled).
    #[serde(default)]
    daily_goal_sessions: u32,
    /// Auto-pause a focus session when the user is away (keeps stats honest).
    #[serde(default = "default_true")]
    afk_pause_enabled: bool,
    /// Minutes of no keyboard/mouse activity before a focus session auto-pauses.
    #[serde(default = "default_afk_timeout")]
    afk_timeout_min: u32,
    /// Opt-in: record which app is foreground *during focus sessions* (name only)
    /// for the dashboard's per-app breakdown. Off by default — no app inspection
    /// happens until the user turns this on (privacy-first, like the AI feature).
    #[serde(default)]
    activity_tracking: bool,
}

fn default_true() -> bool {
    true
}
fn default_summary_hour() -> u32 {
    18
}
fn default_quiet_start() -> u32 {
    22
}
fn default_quiet_end() -> u32 {
    8
}
fn default_afk_timeout() -> u32 {
    3
}
fn default_ambient_kind() -> String {
    "none".to_string()
}
fn default_volume() -> f32 {
    0.5
}

impl Default for ProductivitySettings {
    fn default() -> Self {
        // Classic 25/5/15, long break every 4 sessions; gentle health nudges.
        Self {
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
            ambient_kind: "none".to_string(),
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
        }
    }
}

/// Accumulated productivity stats. Daily counters reset when `day` rolls over
/// (handled in the frontend, which owns the calendar logic).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ProductivityStats {
    /// The calendar day (`YYYY-MM-DD`) the daily counters below belong to.
    day: String,
    focus_seconds_today: u64,
    sessions_today: u32,
    streak_days: u32,
    /// Last day the user completed at least one focus session.
    last_active_day: String,
    /// Last day the evening summary / streak nudge was shown (once-per-day gate).
    #[serde(default)]
    last_summary_day: String,
    /// Lifetime XP; the cat's level is derived from this (gamification).
    #[serde(default)]
    xp: u64,
    /// To-dos marked done today (per-day counter, rolls over with `day`).
    #[serde(default)]
    completed_today: u32,
    /// Lifetime focus sessions completed (drives achievements).
    #[serde(default)]
    sessions_total: u64,
    /// Lifetime to-dos completed (drives achievements).
    #[serde(default)]
    tasks_done_total: u64,
}

/// A single to-do item the cat "guards".
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct TodoItem {
    id: String,
    text: String,
    done: bool,
    /// Focus time accrued against this task while it was the active task.
    #[serde(default)]
    focus_seconds: u64,
    /// Recurrence: "none" | "daily" | "weekly". Recurring items auto-uncheck on rollover.
    #[serde(default = "default_recurrence")]
    recurrence: String,
}

fn default_recurrence() -> String {
    "none".to_string()
}

/// One finished day's totals, kept as a rolling history for the dashboard.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct DayStat {
    date: String,
    #[serde(default)]
    focus_seconds: u64,
    #[serde(default)]
    sessions: u32,
    #[serde(default)]
    completed_todos: u32,
    /// Focus seconds per foreground app for this day (only when activity
    /// tracking was on). App name -> seconds. Empty when nothing was recorded.
    #[serde(default)]
    apps: HashMap<String, u64>,
}

/// What the cat has "learned" about the user (no secrets — safe in
/// productivity.json). `hour_focus` is a 24-slot histogram of focus seconds per
/// hour-of-day; `facts` are durable notes gathered from chat.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ProfileData {
    #[serde(default)]
    hour_focus: Vec<u64>,
    #[serde(default)]
    facts: Vec<String>,
}

/// Serialized to `<app_config_dir>/productivity.json`. Kept separate from
/// `PetConfig` so appearance and productivity data evolve independently.
/// Every field is `#[serde(default)]` so older files stay loadable.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ProductivityState {
    #[serde(default)]
    settings: ProductivitySettings,
    #[serde(default)]
    stats: ProductivityStats,
    #[serde(default)]
    todos: Vec<TodoItem>,
    #[serde(default)]
    profile: ProfileData,
    /// Rolling per-day history (capped in the frontend) for the dashboard.
    #[serde(default)]
    history: Vec<DayStat>,
    /// Ids of unlocked achievements (once-only gate; see `achievements.ts`).
    #[serde(default)]
    achievements: Vec<String>,
    /// Live "today" focus seconds per foreground app (app name -> seconds).
    /// Reset on day rollover (archived into the day's `DayStat.apps` first).
    #[serde(default)]
    app_today: HashMap<String, u64>,
}

fn productivity_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("resolve config dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("create config dir: {e}"))?;
    Ok(dir.join("productivity.json"))
}

#[tauri::command]
fn get_productivity(app: AppHandle) -> Result<ProductivityState, String> {
    let path = productivity_path(&app)?;
    match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("parse productivity: {e}")),
        // Missing/unreadable file is fine on first launch — use defaults.
        Err(_) => Ok(ProductivityState::default()),
    }
}

#[tauri::command]
fn save_productivity(app: AppHandle, state: ProductivityState) -> Result<(), String> {
    let path = productivity_path(&app)?;
    let text =
        serde_json::to_string_pretty(&state).map_err(|e| format!("serialize productivity: {e}"))?;
    fs::write(&path, text).map_err(|e| format!("write productivity: {e}"))
}

// ---------------------------------------------------------------------- //
// AI assistant config (OpenAI-compatible; cloud or local)
// ---------------------------------------------------------------------- //

/// Serialized to `<app_config_dir>/ai.json`, kept separate from the other
/// state because it holds a secret (`api_key`). One OpenAI-compatible config
/// covers OpenAI / OpenRouter / Groq / Ollama / LM Studio etc. Disabled by
/// default — no network egress until the user turns it on.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct AiConfig {
    enabled: bool,
    /// Base URL ending before `/chat/completions` (e.g. an Ollama `/v1`).
    base_url: String,
    /// Bearer token; empty for local providers that need none.
    api_key: String,
    model: String,
    /// Optional custom persona; empty = use the built-in cat persona.
    persona: String,
    temperature: f32,
}

impl Default for AiConfig {
    fn default() -> Self {
        // Default to a local Ollama endpoint so nothing leaves the device
        // until the user opts into a cloud provider.
        Self {
            enabled: false,
            base_url: "http://localhost:11434/v1".to_string(),
            api_key: String::new(),
            model: "llama3.2".to_string(),
            persona: String::new(),
            temperature: 0.7,
        }
    }
}

fn ai_config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("resolve config dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("create config dir: {e}"))?;
    Ok(dir.join("ai.json"))
}

#[tauri::command]
fn get_ai_config(app: AppHandle) -> Result<AiConfig, String> {
    let path = ai_config_path(&app)?;
    match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("parse ai config: {e}")),
        Err(_) => Ok(AiConfig::default()),
    }
}

#[tauri::command]
fn save_ai_config(app: AppHandle, config: AiConfig) -> Result<(), String> {
    let path = ai_config_path(&app)?;
    let text =
        serde_json::to_string_pretty(&config).map_err(|e| format!("serialize ai config: {e}"))?;
    fs::write(&path, text).map_err(|e| format!("write ai config: {e}"))
}

// ---------------------------------------------------------------------- //
// Pomodoro session snapshot (so an in-progress session survives a restart)
// ---------------------------------------------------------------------- //

/// Serialized to `<app_config_dir>/session.json`. Kept in its own file (not in
/// `productivity.json`) because the live session is owned solely by the widget;
/// the settings window also writes the productivity state, which would race.
/// `deadline_ms` is an absolute epoch ms, so the frontend can decide on restart
/// whether the phase is still running or already elapsed while the app was shut.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct SessionSnapshot {
    /// "idle" | "focus" | "short_break" | "long_break".
    #[serde(default)]
    phase: String,
    #[serde(default)]
    deadline_ms: i64,
    #[serde(default)]
    paused: bool,
    #[serde(default)]
    paused_remaining_ms: i64,
    /// Focus sessions completed this run — drives the long-break cadence.
    #[serde(default)]
    completed: u32,
    /// Id of the to-do being focused on this session (`""` = none).
    #[serde(default)]
    active_task_id: String,
}

fn session_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("resolve config dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("create config dir: {e}"))?;
    Ok(dir.join("session.json"))
}

#[tauri::command]
fn get_session(app: AppHandle) -> Result<SessionSnapshot, String> {
    let path = session_path(&app)?;
    match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("parse session: {e}")),
        // Missing/unreadable file is fine — no session to resume.
        Err(_) => Ok(SessionSnapshot::default()),
    }
}

#[tauri::command]
fn save_session(app: AppHandle, snapshot: SessionSnapshot) -> Result<(), String> {
    let path = session_path(&app)?;
    let text =
        serde_json::to_string_pretty(&snapshot).map_err(|e| format!("serialize session: {e}"))?;
    fs::write(&path, text).map_err(|e| format!("write session: {e}"))
}

// ---------------------------------------------------------------------- //
// Settings window
// ---------------------------------------------------------------------- //

/// Open (or focus, if already open) the standalone settings window.
#[tauri::command]
fn open_settings(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("settings") {
        // Already open: un-minimize, reveal and focus it (it may be hidden
        // behind the always-on-top widget on Windows).
        let _ = win.unminimize();
        win.show().map_err(|e| e.to_string())?;
        win.set_focus().map_err(|e| e.to_string())?;
        return Ok(());
    }
    WebviewWindowBuilder::new(&app, "settings", WebviewUrl::App("settings.html".into()))
        .title("Pengaturan — Keselyoleren")
        .inner_size(440.0, 600.0)
        .min_inner_size(380.0, 480.0)
        .resizable(true)
        .maximizable(true)
        .center()
        .focused(true)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Open (or focus, if already open) the standalone statistics dashboard window.
#[tauri::command]
fn open_stats(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("stats") {
        let _ = win.unminimize();
        win.show().map_err(|e| e.to_string())?;
        win.set_focus().map_err(|e| e.to_string())?;
        return Ok(());
    }
    WebviewWindowBuilder::new(&app, "stats", WebviewUrl::App("stats.html".into()))
        .title("Statistik — Keselyoleren")
        .inner_size(560.0, 640.0)
        .min_inner_size(420.0, 480.0)
        .resizable(true)
        .maximizable(true)
        .center()
        .focused(true)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Open (or focus) the unified "Ngobrol" companion. Frameless + transparent and
/// parked under the cat (like the speech bubble), it opens compact and can
/// expand into a full conversation box from its own UI. `chat-opened` tells the
/// webview to (re)start compact under the cat on each open (the window is
/// reused). Initial placement here just avoids a first-paint flash.
#[tauri::command]
fn open_chat(app: AppHandle) -> Result<(), String> {
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "main window missing".to_string())?;

    let win = match app.get_webview_window("chat") {
        Some(w) => w,
        None => WebviewWindowBuilder::new(&app, "chat", WebviewUrl::App("chat.html".into()))
            .title("Ngobrol — Keselyoleren")
            .inner_size(332.0, 264.0)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .shadow(false)
            .visible(false)
            .build()
            .map_err(|e| e.to_string())?,
    };

    // Park centered under the cat (physical px); the webview refines on load.
    if let (Ok(pos), Ok(size), Ok(scale)) =
        (main.outer_position(), main.inner_size(), main.scale_factor())
    {
        let cw = (332.0 * scale) as i32;
        let gap = (10.0 * scale) as i32;
        let x = pos.x + (size.width as i32 - cw) / 2;
        let y = pos.y + size.height as i32 + gap;
        let _ = win.set_position(PhysicalPosition::new(x, y));
    }

    win.show().map_err(|e| e.to_string())?;
    win.set_focus().map_err(|e| e.to_string())?;
    let _ = app.emit("chat-opened", ());
    Ok(())
}

/// Whether the OS still needs the user to grant the permission the global key
/// hook depends on. On macOS the keyboard state read needs Accessibility trust;
/// `checked_new()` returns `None` until it's granted (and triggers the prompt).
/// Other platforms don't gate it, so we never block the onboarding there.
#[tauri::command]
fn needs_accessibility() -> bool {
    // `device_query` is cross-platform, but only macOS gates it behind a
    // permission; elsewhere the global key hook works without a prompt.
    if cfg!(target_os = "macos") {
        DeviceState::checked_new().is_none()
    } else {
        false
    }
}

/// Open the macOS "Privacy & Security → Accessibility" pane so the user can flip
/// the toggle in one click. No-op on other platforms.
#[tauri::command]
fn open_accessibility_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
            .spawn()
            .map_err(|e| format!("open settings: {e}"))?;
    }
    Ok(())
}

/// Open (or focus) the first-run onboarding window that explains why the cat
/// needs Accessibility and links straight to the settings pane. A normal
/// decorated window (not the click-through bubble) so it can hold buttons.
#[tauri::command]
fn open_onboarding(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("onboarding") {
        let _ = win.unminimize();
        win.show().map_err(|e| e.to_string())?;
        win.set_focus().map_err(|e| e.to_string())?;
        return Ok(());
    }
    WebviewWindowBuilder::new(&app, "onboarding", WebviewUrl::App("onboarding.html".into()))
        .title("Selamat datang — Keselyoleren")
        .inner_size(440.0, 560.0)
        .min_inner_size(380.0, 480.0)
        .resizable(false)
        .always_on_top(true)
        .center()
        .focused(true)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Open the right-click context menu in its own fixed-size window at the
/// current cursor position. A dedicated window means the menu keeps one
/// constant size no matter how the (resizable) cat widget is scaled.
#[tauri::command]
fn open_context_menu(app: AppHandle) -> Result<(), String> {
    // Global cursor position (physical px) — read from the main widget window.
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "main window missing".to_string())?;
    let cursor = main.cursor_position().map_err(|e| e.to_string())?;

    let win = match app.get_webview_window("menu") {
        Some(w) => w,
        None => WebviewWindowBuilder::new(&app, "menu", WebviewUrl::App("menu.html".into()))
            // Generous initial size; menu.ts shrink-wraps to the panel on show.
            .inner_size(240.0, 360.0)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .shadow(false)
            .visible(false)
            .build()
            .map_err(|e| e.to_string())?,
    };

    win.set_position(PhysicalPosition::new(cursor.x, cursor.y))
        .map_err(|e| e.to_string())?;
    // Re-assert always-on-top each open: on Windows a transparent, never-focused
    // window can otherwise come up behind the cat and look like "nothing opened".
    let _ = win.set_always_on_top(true);
    let _ = win.unminimize();
    win.show().map_err(|e| e.to_string())?;
    win.set_focus().map_err(|e| e.to_string())?;
    Ok(())
}

/// Called by the bubble window once its script has loaded — confirms (in the
/// terminal) that the webview is alive and its listeners are registered.
/// (The bubble window itself is declared statically in `tauri.conf.json`, the
/// same reliable startup path as the main widget.)
#[tauri::command]
fn bubble_ready() {
    eprintln!("[bubble] webview loaded + listeners ready");
}

/// Build the system-tray icon + menu. Focus actions are routed through the
/// same `menu-action` event the right-click menu uses (the widget owns the
/// Pomodoro state), so there's one source of truth; settings/quit are handled
/// directly here.
fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let focus_i = MenuItem::with_id(app, "tray_focus", "🍅 Mulai / Jeda Fokus", true, None::<&str>)?;
    let stop_i = MenuItem::with_id(app, "tray_stop", "⏹ Stop Fokus", true, None::<&str>)?;
    let summary_i =
        MenuItem::with_id(app, "tray_summary", "📋 Ringkasan hari ini", true, None::<&str>)?;
    let stats_i = MenuItem::with_id(app, "tray_stats", "📊 Statistik", true, None::<&str>)?;
    let feed_i = MenuItem::with_id(app, "tray_feed", "🐟 Kasih makan", true, None::<&str>)?;
    // The pet's name (custom, or the global default) is used in the tray label
    // and tooltip so it's referred to by name everywhere.
    let name = read_pet_config(app)
        .name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_PET_NAME.to_string());
    let chat_i = MenuItem::with_id(
        app,
        "tray_chat",
        &format!("💬 Ngobrol sama {name}"),
        true,
        None::<&str>,
    )?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let settings_i = MenuItem::with_id(app, "tray_settings", "⚙️ Pengaturan…", true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit_i = MenuItem::with_id(app, "tray_quit", "Keluar", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&focus_i, &stop_i, &summary_i, &stats_i, &feed_i, &chat_i, &sep1, &settings_i, &sep2, &quit_i],
    )?;

    let mut builder = TrayIconBuilder::new()
        .tooltip(&name)
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "tray_focus" => {
                let _ = app.emit("menu-action", "pomodoro-toggle");
            }
            "tray_stop" => {
                let _ = app.emit("menu-action", "pomodoro-stop");
            }
            "tray_summary" => {
                let _ = app.emit("menu-action", "summary");
            }
            "tray_stats" => {
                let _ = open_stats(app.clone());
            }
            "tray_feed" => {
                let _ = app.emit("menu-action", "feed");
            }
            "tray_chat" => {
                let _ = open_chat(app.clone());
            }
            "tray_settings" => {
                let _ = open_settings(app.clone());
            }
            "tray_quit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

// ---------------------------------------------------------------------- //
// Window resizing (DPI-safe)
// ---------------------------------------------------------------------- //

fn clamp_size(value: f64) -> f64 {
    value.clamp(MIN_SIZE, MAX_SIZE)
}

/// Grow/shrink the (square) widget by `delta` logical px; returns new size.
///
/// Using *logical* size keeps the window from drifting on Windows High-DPI
/// displays, where physical and logical pixels differ.
#[tauri::command]
fn resize_window(window: Window, delta: f64) -> Result<f64, String> {
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let physical = window.inner_size().map_err(|e| e.to_string())?;
    let current = physical.width as f64 / scale;
    let next = clamp_size(current + delta);
    window
        .set_size(LogicalSize::new(next, next))
        .map_err(|e| e.to_string())?;
    Ok(next)
}

/// Set an absolute (square) widget size — used to restore the saved size.
#[tauri::command]
fn set_window_size(window: Window, size: f64) -> Result<(), String> {
    let next = clamp_size(size);
    window
        .set_size(LogicalSize::new(next, next))
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------- //
// Global keyboard state (polling)
// ---------------------------------------------------------------------- //

/// Spawn the global key watcher on its own OS thread.
///
/// We *poll* the keyboard state (~60 Hz) instead of installing an event tap.
/// `device_query` reads raw key state without decoding key names, which avoids
/// the macOS Carbon-decode crash that force-closed the app while typing under
/// the old `rdev` hook. Polling also naturally de-bounces auto-repeat (we only
/// react to press *edges*, not the OS key-repeat stream).
fn spawn_global_key_hook(app: AppHandle) {
    thread::spawn(move || key_state_worker(app));
}

/// Watch the pressed-key set and translate edges into `key-down` / `key-up`.
///
/// `key-down` fires whenever a *new* key goes down (so the frontend can
/// alternate paws); `key-up` fires once, `RELEASE_DEBOUNCE` after the last key
/// is released.
fn key_state_worker(app: AppHandle) {
    // Reading global key state needs macOS Accessibility permission. A freshly
    // installed app doesn't have it yet, and `DeviceState::new()` *asserts* on
    // it — which, with `panic = "abort"` in the release profile, aborts the
    // whole process (SIGABRT) the moment this thread starts. (It only bites the
    // built/installed app; `tauri dev` unwinds the panicking thread instead.)
    //
    // Use the non-panicking constructor: it triggers the OS permission prompt,
    // and we simply wait until the user grants it, then start watching — no
    // crash, and no relaunch required once permission is given.
    // Track whether we had to wait for permission: if so, the onboarding window
    // is showing and we tell it (and the cat) the moment access is granted —
    // no relaunch needed. If access was there from the start, stay silent.
    let mut waited = false;
    let device = loop {
        if let Some(d) = DeviceState::checked_new() {
            break d;
        }
        waited = true;
        thread::sleep(Duration::from_secs(2));
    };
    if waited {
        let _ = app.emit("accessibility-granted", ());
    }

    let mut prev: Vec<Keycode> = Vec::new();
    let mut typing = false;
    let mut release_deadline: Option<Instant> = None;

    loop {
        let keys = device.get_keys();

        // A press edge = any key down now that wasn't down last sample.
        let new_press = keys.iter().any(|k| !prev.contains(k));
        if new_press {
            typing = true;
            release_deadline = None;
            let _ = app.emit("key-down", ());
        }

        if keys.is_empty() {
            // Arm the release timer once, when the last key lifts.
            if typing && release_deadline.is_none() {
                release_deadline = Some(Instant::now() + RELEASE_DEBOUNCE);
            }
            if let Some(deadline) = release_deadline {
                if Instant::now() >= deadline {
                    typing = false;
                    release_deadline = None;
                    let _ = app.emit("key-up", ());
                }
            }
        } else {
            // Still holding something — cancel any pending release.
            release_deadline = None;
        }

        prev = keys;
        thread::sleep(POLL_INTERVAL);
    }
}

// ---------------------------------------------------------------------- //
// Cursor tracking (eyes follow the mouse)
// ---------------------------------------------------------------------- //

/// Poll the global cursor position and emit a normalized look direction.
///
/// All coordinates come from Tauri in *physical* pixels (cursor, window
/// position, window size) so they share one space on every platform — no
/// per-OS scaling math. The emitted `look` payload is `[dx, dy]`, each in
/// `[-1, 1]`, pointing from the widget's centre toward the cursor.
fn spawn_eye_tracker(app: AppHandle) {
    thread::spawn(move || {
        // Seed out of range so the very first reading is always sent.
        let mut last = (2.0_f64, 2.0_f64);

        loop {
            if let Some(win) = app.get_webview_window("main") {
                if let (Ok(cursor), Ok(pos), Ok(size)) =
                    (win.cursor_position(), win.outer_position(), win.inner_size())
                {
                    let half_w = (size.width as f64 / 2.0).max(1.0);
                    let half_h = (size.height as f64 / 2.0).max(1.0);
                    let cx = pos.x as f64 + half_w;
                    let cy = pos.y as f64 + half_h;

                    // Soft falloff: pupils reach their limit ~1.5 widgets away.
                    let dx = ((cursor.x - cx) / (half_w * 3.0)).clamp(-1.0, 1.0);
                    let dy = ((cursor.y - cy) / (half_h * 3.0)).clamp(-1.0, 1.0);

                    // Only emit on meaningful change to avoid flooding the IPC.
                    if (dx - last.0).abs() > 0.012 || (dy - last.1).abs() > 0.012 {
                        last = (dx, dy);
                        let _ = app.emit("look", [dx, dy]);
                    }
                }
            }
            thread::sleep(EYE_POLL_INTERVAL);
        }
    });
}

// ---------------------------------------------------------------------- //
// Foreground-app activity tracking (focus-time breakdown, opt-in)
// ---------------------------------------------------------------------- //

/// Shared on/off switch for the activity tracker, flipped by the frontend via
/// `set_activity_tracking`. While `false` the worker never touches any native
/// window API — so no app inspection happens unless the user opted in *and* a
/// focus session is running. Stored as Tauri managed state.
struct ActivityFlag(Arc<AtomicBool>);

/// Payload for the `active-app` event (the foreground app's name only).
#[derive(Clone, Serialize)]
struct ActiveApp {
    app: String,
}

/// Enable/disable foreground-app sampling. The widget calls this on focus
/// start/stop (gated by the `activity_tracking` setting), so the native read
/// below only runs during an opted-in focus session.
#[tauri::command]
fn set_activity_tracking(flag: State<ActivityFlag>, enabled: bool) {
    flag.0.store(enabled, Ordering::Relaxed);
}

/// Poll the foreground app (name only) and emit `active-app` on change.
///
/// Gated by the shared `ActivityFlag`: when off, we sleep without calling the
/// OS at all. We deliberately read only `app_name` (never the window title), so
/// macOS needs no Screen Recording permission. On Wayland the query errors out
/// and we simply skip — the feature becomes a silent no-op there.
fn spawn_activity_tracker(app: AppHandle, flag: Arc<AtomicBool>) {
    thread::spawn(move || {
        let mut last_app = String::new();
        loop {
            if flag.load(Ordering::Relaxed) {
                if let Ok(win) = active_win_pos_rs::get_active_window() {
                    let name = win.app_name;
                    if !name.is_empty() && name != last_app {
                        last_app = name.clone();
                        let _ = app.emit("active-app", ActiveApp { app: name });
                    }
                }
            } else if !last_app.is_empty() {
                // Forget the last app so re-enabling re-emits the current one.
                last_app.clear();
            }
            thread::sleep(ACTIVITY_POLL_INTERVAL);
        }
    });
}

// ---------------------------------------------------------------------- //
// Window position restore (DPI/monitor-safe)
// ---------------------------------------------------------------------- //

/// Move the main widget back to its last-saved position, but only if that point
/// still lands on a connected monitor. Run from `setup` (before the webview
/// paints) so there's no visible jump from the centered default. If no position
/// is saved, or the saved spot is off-screen (e.g. an unplugged monitor), we do
/// nothing and the window keeps its centered default.
fn restore_main_position(app: &AppHandle) {
    let cfg = read_pet_config(app);
    let (Some(x), Some(y)) = (cfg.pos_x, cfg.pos_y) else {
        return;
    };
    let Some(main) = app.get_webview_window("main") else {
        return;
    };
    let Ok(monitors) = main.available_monitors() else {
        return;
    };
    // Keep the saved top-left only if it falls inside some monitor's bounds, so
    // the cat can't get stranded off-screen after a display change.
    let on_screen = monitors.iter().any(|m| {
        let p = m.position();
        let s = m.size();
        x >= p.x && x < p.x + s.width as i32 && y >= p.y && y < p.y + s.height as i32
    });
    if on_screen {
        let _ = main.set_position(PhysicalPosition::new(x, y));
    }
}

// ---------------------------------------------------------------------- //
// App entry
// ---------------------------------------------------------------------- //

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None::<Vec<&str>>,
        ))
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            get_config,
            save_config,
            get_productivity,
            save_productivity,
            get_ai_config,
            save_ai_config,
            get_session,
            save_session,
            resize_window,
            set_window_size,
            open_settings,
            open_stats,
            open_chat,
            open_context_menu,
            open_onboarding,
            open_accessibility_settings,
            needs_accessibility,
            set_activity_tracking,
            bubble_ready,
        ])
        .setup(|app| {
            // Put the cat back where the user last left it before it paints.
            restore_main_position(app.handle());
            spawn_global_key_hook(app.handle().clone());
            spawn_eye_tracker(app.handle().clone());
            // Activity tracker starts off; the widget flips it on per focus
            // session when the user has opted in.
            let activity_flag = Arc::new(AtomicBool::new(false));
            app.manage(ActivityFlag(activity_flag.clone()));
            spawn_activity_tracker(app.handle().clone(), activity_flag);
            setup_tray(app.handle())?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the cat fully quits. The always-present (hidden) bubble
            // window would otherwise keep the app alive invisibly.
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { .. } = event {
                    window.app_handle().exit(0);
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Keselyoleren");
}

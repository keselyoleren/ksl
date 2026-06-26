//! Keselyoleren — Tauri backend.
//!
//! Responsibilities:
//!   * Global keyboard state polling via `device_query` (runs off the UI thread).
//!   * Debounced "typing" state machine -> emits `key-down` / `key-up`.
//!   * Window resize command (DPI-safe, logical pixels, clamped).
//!   * Load/save of the user's config (custom skin paths + last size).
//!   * Settings window + importing user-uploaded images into app data.

use std::fs;
use std::path::PathBuf;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use device_query::{DeviceQuery, DeviceState, Keycode};
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder,
    Window,
};

/// Minimum / maximum widget edge length in logical pixels.
const MIN_SIZE: f64 = 100.0;
const MAX_SIZE: f64 = 600.0;

/// Hold-delay so fast typists don't make the paws flicker (spec: 100–150ms).
const RELEASE_DEBOUNCE: Duration = Duration::from_millis(120);

/// How often we sample the global keyboard state (~60 Hz).
const POLL_INTERVAL: Duration = Duration::from_millis(16);

/// How often we sample the global cursor position for eye-tracking (~30 Hz).
const EYE_POLL_INTERVAL: Duration = Duration::from_millis(33);

// ---------------------------------------------------------------------- //
// Config persistence
// ---------------------------------------------------------------------- //

/// Serialized to `<app_config_dir>/config.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PetConfig {
    /// Absolute path to a custom idle skin image, if any. Takes precedence
    /// over `preset`.
    idle_skin: Option<String>,
    /// Absolute path to a custom typing skin image, if any. Takes precedence
    /// over `preset`.
    typing_skin: Option<String>,
    /// Chosen built-in cat style id (e.g. "orange"); `None` = classic.
    /// `serde(default)` keeps configs written before this field was added
    /// loadable.
    #[serde(default)]
    preset: Option<String>,
    /// Last widget edge length (logical px) so size persists across runs.
    scale: Option<f64>,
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

/// Directory where user-uploaded skins are copied so they survive even if the
/// original file is moved or deleted: `<app_config_dir>/skins`.
fn skins_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("resolve config dir: {e}"))?
        .join("skins");
    fs::create_dir_all(&dir).map_err(|e| format!("create skins dir: {e}"))?;
    Ok(dir)
}

/// Copy a user-picked image into the app's `skins` dir and return the new
/// absolute path. `kind` ("idle"/"typing") just prefixes the filename so the
/// two slots don't collide. The original file is left untouched.
#[tauri::command]
fn import_image(app: AppHandle, kind: String, src: String) -> Result<String, String> {
    let src_path = PathBuf::from(&src);
    let ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("png")
        .to_lowercase();
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dest = skins_dir(&app)?.join(format!("{kind}_{stamp}.{ext}"));
    fs::copy(&src_path, &dest).map_err(|e| format!("copy image: {e}"))?;
    Ok(dest.to_string_lossy().into_owned())
}

/// Delete a previously-imported skin file, but only if it lives inside our own
/// `skins` dir (never touch a user's original file referenced by absolute path).
#[tauri::command]
fn remove_imported_image(app: AppHandle, path: String) -> Result<(), String> {
    let dir = skins_dir(&app)?;
    let target = PathBuf::from(&path);
    if target.starts_with(&dir) && target.exists() {
        fs::remove_file(&target).map_err(|e| format!("remove image: {e}"))?;
    }
    Ok(())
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
            .inner_size(200.0, 196.0)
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
    win.show().map_err(|e| e.to_string())?;
    win.set_focus().map_err(|e| e.to_string())?;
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
    let device = loop {
        if let Some(d) = DeviceState::checked_new() {
            break d;
        }
        thread::sleep(Duration::from_secs(2));
    };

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
// App entry
// ---------------------------------------------------------------------- //

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            get_config,
            save_config,
            resize_window,
            set_window_size,
            import_image,
            remove_imported_image,
            open_settings,
            open_context_menu,
        ])
        .setup(|app| {
            spawn_global_key_hook(app.handle().clone());
            spawn_eye_tracker(app.handle().clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Keselyoleren");
}

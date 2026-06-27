/**
 * menu.ts
 * -------
 * Drives the standalone right-click menu window. The cat widget window is
 * resizable (scroll-to-resize), so the menu used to be clipped/scaled by it.
 * Hosting the menu in its own fixed-size window keeps it constant.
 *
 * This window only *reports* the chosen action back to the main window (via a
 * `menu-action` event); the main window owns all the handlers, so there is a
 * single source of truth for skin swapping, reset, settings and quit.
 *
 * The menu is *contextual*: on every open it reads the live Pomodoro snapshot
 * (`get_session`) and adapts — a status header, a focus label that flips
 * between Start / Pause / Resume, and a Stop item that disables when idle. It
 * also supports arrow-key navigation, so it feels like a native menu.
 */

import { emit } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { LogicalSize } from "@tauri-apps/api/dpi";
import { resolvePetName, fillPetName } from "./petName";

const win = getCurrentWindow();
const panel = document.getElementById("menu") as HTMLDivElement;
const list = document.getElementById("list") as HTMLUListElement;
const statusEl = document.getElementById("status") as HTMLDivElement;
const statusText = document.getElementById("statusText") as HTMLSpanElement;
const focusLabel = document.getElementById("focusLabel") as HTMLSpanElement;
const stopItem = document.getElementById("stopItem") as HTMLLIElement;

/** Mirrors the Rust `SessionSnapshot` (serde snake_case). */
interface RustSession {
  phase: string;
  deadline_ms: number;
  paused: boolean;
  paused_remaining_ms: number;
  completed: number;
  active_task_id: string;
}

interface RustTodo {
  id: string;
  text: string;
  done: boolean;
}

const taskLabel = document.getElementById("taskLabel") as HTMLLIElement;
/** Cap on tasks listed in the menu so it stays compact. */
const MAX_TASKS = 6;

const isMac = navigator.platform.toUpperCase().includes("MAC");
/** action -> single hotkey letter; mirrors `HOTKEYS` in main.ts. */
const HOTKEY_KEYS: Record<string, string> = {
  "pomodoro-toggle": "F",
  "pomodoro-stop": "S",
  summary: "R",
  stats: "D",
  chat: "C",
  settings: "G",
  pet: "E",
  feed: "M",
};
/** Platform-styled hint label (⌘⌥X on macOS, Ctrl+Alt+X elsewhere). */
function hintFor(key: string): string {
  return isMac ? `⌘⌥${key}` : `Ctrl+Alt+${key}`;
}
/** Fill the hotkey hint on every static menu item that has one. */
function applyHints(): void {
  list.querySelectorAll<HTMLLIElement>("li[data-action]").forEach((li) => {
    const span = li.querySelector<HTMLElement>(".menu__hint");
    const key = HOTKEY_KEYS[li.dataset.action ?? ""];
    if (span && key) span.textContent = hintFor(key);
  });
}

function dismiss(): void {
  void win.hide();
}

/** "MM:SS" from ms (rounded up, clamped at 0). */
function fmtClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Rebuild the per-task focus picker under the static items. Each open to-do
 * becomes a selectable `<li>` emitting `set-active-task:<id>`; a "lepas" item
 * appears when a task is active. Injected as siblings after `#taskLabel` so the
 * existing arrow-key navigation (which scans `li[data-action]`) includes them.
 */
function renderTaskPicker(todos: RustTodo[], activeId: string): void {
  list.querySelectorAll(".task-item").forEach((el) => el.remove());
  const open = todos.filter((t) => !t.done).slice(0, MAX_TASKS);
  taskLabel.hidden = open.length === 0 && !activeId;

  let anchor: HTMLElement = taskLabel;
  const addItem = (action: string, icon: string, text: string): void => {
    const li = document.createElement("li");
    li.className = "task-item";
    li.dataset.action = action;
    const i = document.createElement("span");
    i.className = "menu__icon";
    i.textContent = icon;
    const t = document.createElement("span");
    t.className = "menu__text";
    t.textContent = text;
    li.append(i, t);
    anchor.insertAdjacentElement("afterend", li);
    anchor = li;
  };

  for (const todo of open) {
    addItem(`set-active-task:${todo.id}`, todo.id === activeId ? "🎯" : "○", todo.text);
  }
  if (activeId) addItem("clear-active-task", "✕", "Lepas tugas fokus");
}

/** Paint the status header + focus label from the live session snapshot. */
async function refreshState(): Promise<void> {
  let snap: RustSession;
  try {
    snap = await invoke<RustSession>("get_session");
  } catch {
    snap = {
      phase: "idle",
      deadline_ms: 0,
      paused: false,
      paused_remaining_ms: 0,
      completed: 0,
      active_task_id: "",
    };
  }

  const phase = snap.phase || "idle";
  const active = phase !== "idle";
  const remaining = snap.paused ? snap.paused_remaining_ms : snap.deadline_ms - Date.now();
  const clock = fmtClock(remaining);
  const isFocus = phase === "focus";

  // The pet's name (custom or global default) personalizes the menu.
  let name = resolvePetName(null);
  try {
    const cfg = await invoke<{ name?: string | null }>("get_config");
    name = resolvePetName(cfg.name);
  } catch {
    /* fall back to the default name */
  }
  fillPetName(name);

  // Status header: state colour (data-state) + a friendly line.
  let state = "idle";
  let text = `${name} lagi santai 🐾`;
  if (active && snap.paused) {
    state = "paused";
    text = `${isFocus ? "Fokus" : "Istirahat"} dijeda · ${clock}`;
  } else if (active) {
    state = isFocus ? "focus" : "break";
    text = `${isFocus ? "🍅 Fokus" : "☕ Istirahat"} · ${clock} lagi`;
  }
  statusEl.dataset.state = state;
  statusText.textContent = text;

  // Focus item flips meaning with state; Stop is meaningless when idle.
  focusLabel.textContent = !active ? "Mulai Fokus" : snap.paused ? "Lanjutkan Fokus" : "Jeda Fokus";
  stopItem.classList.toggle("is-disabled", !active);

  // Per-task focus picker + daily-goal line, from the live productivity state.
  let todos: RustTodo[] = [];
  let goalLine = "";
  try {
    const prod = await invoke<{
      todos?: RustTodo[];
      stats?: { sessions_today?: number };
      settings?: { daily_goal_sessions?: number };
    }>("get_productivity");
    todos = Array.isArray(prod.todos) ? prod.todos : [];
    const goal = prod.settings?.daily_goal_sessions ?? 0;
    if (goal > 0) goalLine = ` · 🏁 ${prod.stats?.sessions_today ?? 0}/${goal}`;
  } catch {
    /* no productivity state available */
  }
  renderTaskPicker(todos, snap.active_task_id || "");

  // Surface the active task + goal progress in the header.
  const activeTask = todos.find((t) => t.id === snap.active_task_id);
  const taskLine = activeTask && active ? ` · 🎯 ${activeTask.text}` : "";
  statusText.textContent = `${text}${taskLine}${goalLine}`;
}

/** Currently selectable items (skips separators + disabled). */
function items(): HTMLLIElement[] {
  return Array.from(list.querySelectorAll<HTMLLIElement>("li[data-action]:not(.is-disabled)"));
}

let focusIndex = 0;
function setFocus(i: number): void {
  const els = items();
  if (!els.length) return;
  focusIndex = (i + els.length) % els.length;
  list.querySelectorAll("li").forEach((el) => el.classList.remove("is-focused"));
  els[focusIndex].classList.add("is-focused");
}

/** Run the chosen action, then dismiss. */
async function runAction(action: string): Promise<void> {
  // IMPORTANT: dispatch the action and *await* it BEFORE hiding the window.
  // On Windows (WebView2) hiding the webview first drops the in-flight IPC
  // message, so the action would silently never reach the backend.
  try {
    if (action === "settings") await invoke("open_settings");
    else if (action === "stats") await invoke("open_stats");
    else if (action === "chat") await invoke("open_chat");
    else await emit("menu-action", action);
  } catch (err) {
    console.error("menu action failed", action, err);
  }
  dismiss();
}

/** Shrink-wrap the window to the panel so there is no dead transparent area. */
async function fitToPanel(): Promise<void> {
  const rect = panel.getBoundingClientRect();
  // rect already includes the 6px top/left inset; add 6px again for the shadow.
  await win.setSize(new LogicalSize(Math.ceil(rect.right) + 6, Math.ceil(rect.bottom) + 6));
}

/** Re-read state, re-fit, and reset the keyboard selection — on every open. */
async function onShow(): Promise<void> {
  await refreshState();
  await fitToPanel();
  setFocus(0);
}

// --- Interactions ------------------------------------------------------- //

list.addEventListener("click", (e) => {
  const li = (e.target as HTMLElement).closest("li[data-action]") as HTMLLIElement | null;
  if (!li || li.classList.contains("is-disabled")) return;
  void runAction(li.dataset.action!);
});

// Hover and keyboard share one highlight: moving the mouse updates the index.
list.addEventListener("mousemove", (e) => {
  const li = (e.target as HTMLElement).closest("li[data-action]:not(.is-disabled)") as HTMLLIElement | null;
  if (!li) return;
  const idx = items().indexOf(li);
  if (idx >= 0 && idx !== focusIndex) setFocus(idx);
});

window.addEventListener("keydown", (e) => {
  switch (e.key) {
    case "ArrowDown":
      e.preventDefault();
      setFocus(focusIndex + 1);
      break;
    case "ArrowUp":
      e.preventDefault();
      setFocus(focusIndex - 1);
      break;
    case "Home":
      e.preventDefault();
      setFocus(0);
      break;
    case "End":
      e.preventDefault();
      setFocus(items().length - 1);
      break;
    case "Enter":
    case " ": {
      e.preventDefault();
      const el = items()[focusIndex];
      if (el) void runAction(el.dataset.action!);
      break;
    }
    case "Escape":
      dismiss();
      break;
  }
});

// Dismiss when the menu loses focus or on a click in the transparent margin.
window.addEventListener("blur", dismiss);
window.addEventListener("mousedown", (e) => {
  if (!panel.contains(e.target as Node)) dismiss();
});

// The window is reused across opens, so refresh on every (re)focus — not just
// on first script load (same pattern as the ask bar).
void win.onFocusChanged(({ payload: focused }) => {
  if (focused) void onShow();
});

// Fill the static hotkey hints once.
applyHints();

void onShow();

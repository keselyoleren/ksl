/**
 * settings.ts
 * -----------
 * Drives the standalone settings window:
 *   - pick a built-in cat style
 *   - adjust the cat's size
 * Every change is persisted via `save_config` and broadcast with a
 * `config-updated` event so the live widget reapplies it without a restart.
 */

import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { catStyleById, CAT_STYLES, isStyleUnlocked } from "./catStyles";
import { resolvePetName, fillPetName } from "./petName";
import { levelProgress } from "./progress";
import {
  type ProductivityState,
  type ProductivitySettings,
  type AmbientKind,
  type TodoRecurrence,
  defaultState,
  loadProductivity,
  saveProductivity,
  todayStr,
  formatDuration,
} from "./productivity";
import { addTodo, toggleTodo, removeTodo } from "./todos";
import { ACHIEVEMENTS } from "./achievements";
import { enable as enableAutostart, disable as disableAutostart, isEnabled as isAutostartEnabled } from "@tauri-apps/plugin-autostart";
import { type AiConfig, DEFAULT_AI, loadAiConfig, saveAiConfig, pingAi } from "./ai";
import { topHours, hourLabel } from "./profile";

/** Mirrors the Rust `PetConfig` struct. */
interface PetConfig {
  preset: string | null;
  /** User-chosen pet name (greetings/menu/tray/AI persona); empty = generic. */
  name: string | null;
  scale: number | null;
  /** Last window top-left (physical px); preserved here, edited only by the widget. */
  pos_x: number | null;
  pos_y: number | null;
}

let config: PetConfig = { preset: null, name: null, scale: null, pos_x: null, pos_y: null };

// ------------------------------------------------------------------ //
// DOM helpers
// ------------------------------------------------------------------ //

const sizeInput = document.getElementById("size") as HTMLInputElement;
const sizeValue = document.getElementById("sizeValue") as HTMLOutputElement;
const presetsGrid = document.getElementById("presets") as HTMLDivElement;
const petNameInput = document.getElementById("petName") as HTMLInputElement;

/** Build the style swatch buttons once. */
function buildPresets(): void {
  for (const style of CAT_STYLES) {
    const btn = document.createElement("button");
    btn.className = "preset";
    btn.dataset.id = style.id;
    btn.dataset.unlock = String(style.unlockLevel);
    btn.innerHTML = `<img alt="${style.name}" src="${style.preview().idle}" /><span>${style.name}</span><span class="preset__lock" hidden></span>`;
    btn.addEventListener("click", () => void choosePreset(style.id));
    presetsGrid.appendChild(btn);
  }
}

/** Highlight the active style swatch. */
function markActivePreset(): void {
  const active = catStyleById(config.preset).id;
  presetsGrid.querySelectorAll<HTMLElement>(".preset").forEach((el) => {
    el.classList.toggle("is-active", el.dataset.id === active);
  });
}

function render(): void {
  markActivePreset();
  const scale = config.scale && config.scale > 0 ? Math.round(config.scale) : 220;
  sizeInput.value = String(scale);
  sizeValue.textContent = `${scale} px`;
  petNameInput.value = config.name ?? "";
  applyPetName();
}

/** Reflect the pet's name (custom or default) across the settings UI. */
function applyPetName(): void {
  const name = resolvePetName(config.name);
  fillPetName(name);
  aiPersona.placeholder = `Biarkan kosong untuk persona bawaan (${name}).`;
}

// ------------------------------------------------------------------ //
// Tabs — split the (long) settings into navigable categories.
// ------------------------------------------------------------------ //

function wireTabs(): void {
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("#tabs .tab"));
  const panels = Array.from(document.querySelectorAll<HTMLElement>(".panel"));
  const activate = (name: string): void => {
    tabs.forEach((t) => t.classList.toggle("is-active", t.dataset.tab === name));
    panels.forEach((p) => (p.hidden = p.dataset.panel !== name));
  };
  for (const t of tabs) {
    t.addEventListener("click", () => activate(t.dataset.tab!));
  }
}

// ------------------------------------------------------------------ //
// "Saved" toast — gentle confirmation that a change was persisted.
// ------------------------------------------------------------------ //

const toast = document.getElementById("toast") as HTMLElement;
let toastTimer: number | undefined;
function flashSaved(): void {
  toast.classList.add("is-show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove("is-show"), 1200);
}

// ------------------------------------------------------------------ //
// Persistence — save + broadcast so the widget live-updates
// ------------------------------------------------------------------ //

async function persist(): Promise<void> {
  try {
    await invoke("save_config", { config });
    await emit("config-updated");
    flashSaved();
  } catch (e) {
    console.error("persist failed", e);
  }
}

// ------------------------------------------------------------------ //
// Preset actions
// ------------------------------------------------------------------ //

/** Switch the built-in cat style. */
async function choosePreset(id: string): Promise<void> {
  // Locked styles can't be selected until the cat reaches their level.
  if (!isStyleUnlocked(catStyleById(id), currentLevel())) return;
  config.preset = id;
  render();
  await persist();
}

// ------------------------------------------------------------------ //
// Wiring
// ------------------------------------------------------------------ //

// Size slider — live (debounced) so dragging it resizes the cat smoothly.
let sizeTimer: number | undefined;
sizeInput.addEventListener("input", () => {
  const next = Number(sizeInput.value);
  sizeValue.textContent = `${next} px`;
  config.scale = next;
  if (sizeTimer) clearTimeout(sizeTimer);
  sizeTimer = window.setTimeout(() => void persist(), 120);
});

// Pet name — debounced so typing stays smooth; empty trims to null.
let nameTimer: number | undefined;
petNameInput.addEventListener("input", () => {
  config.name = petNameInput.value.trim() || null;
  applyPetName(); // update headings/placeholder live as they type
  if (nameTimer) clearTimeout(nameTimer);
  nameTimer = window.setTimeout(() => void persist(), 300);
});

document.getElementById("resetAll")!.addEventListener("click", async () => {
  config.preset = null; // back to the default cat (Mochi)
  config.name = null; // clear the custom name
  config.scale = 220; // standard size
  config.pos_x = null; // recenter the cat on next launch
  config.pos_y = null;
  render();
  await persist();
});

// ------------------------------------------------------------------ //
// Productivity: Pomodoro / reminders / stats / to-do
//
// This window edits its own copy of the productivity state, then saves +
// broadcasts `productivity-updated` so the widget reapplies it live (mirrors
// the skin/`config-updated` flow above).
// ------------------------------------------------------------------ //

let prod: ProductivityState = defaultState();

/** Numeric Pomodoro/reminder inputs, keyed by their ProductivitySettings field. */
const numFields: [keyof ProductivitySettings, string][] = [
  ["focus_min", "focusMin"],
  ["short_break_min", "shortBreakMin"],
  ["long_break_min", "longBreakMin"],
  ["sessions_before_long", "sessionsBeforeLong"],
  ["daily_goal_sessions", "dailyGoalSessions"],
  ["afk_timeout_min", "afkTimeoutMin"],
  ["water_interval_min", "waterIntervalMin"],
  ["summary_hour", "summaryHour"],
  ["quiet_start_hour", "quietStartHour"],
  ["quiet_end_hour", "quietEndHour"],
];
/** Numeric settings that are hours-of-day (clamp 0–23). */
const HOUR_FIELDS = new Set<keyof ProductivitySettings>([
  "summary_hour",
  "quiet_start_hour",
  "quiet_end_hour",
]);
/** Numeric settings allowed to be 0 (a feature switch, not a duration). */
const ZERO_OK_FIELDS = new Set<keyof ProductivitySettings>(["daily_goal_sessions"]);
const healthToggle = document.getElementById("healthReminders") as HTMLInputElement;
const eyeToggle = document.getElementById("eye2020") as HTMLInputElement;
const chatterToggle = document.getElementById("chatter") as HTMLInputElement;
const summaryToggle = document.getElementById("dailySummary") as HTMLInputElement;
const suggestToggle = document.getElementById("smartSuggestions") as HTMLInputElement;
const soundEnabled = document.getElementById("soundEnabled") as HTMLInputElement;
const ambientKind = document.getElementById("ambientKind") as HTMLSelectElement;
const volumeInput = document.getElementById("volume") as HTMLInputElement;
const chimesEnabled = document.getElementById("chimesEnabled") as HTMLInputElement;
const quietHoursEnabled = document.getElementById("quietHoursEnabled") as HTMLInputElement;
const focusMode = document.getElementById("focusMode") as HTMLInputElement;
const afkPause = document.getElementById("afkPause") as HTMLInputElement;
const activityTracking = document.getElementById("activityTracking") as HTMLInputElement;
const todoForm = document.getElementById("todoForm") as HTMLFormElement;
const todoInput = document.getElementById("todoInput") as HTMLInputElement;
const todoList = document.getElementById("todoList") as HTMLUListElement;
const autostartToggle = document.getElementById("autostart") as HTMLInputElement;
const aiEnabled = document.getElementById("aiEnabled") as HTMLInputElement;
const aiPreset = document.getElementById("aiPreset") as HTMLSelectElement;
const aiBaseUrl = document.getElementById("aiBaseUrl") as HTMLInputElement;
const aiModel = document.getElementById("aiModel") as HTMLInputElement;
const aiApiKey = document.getElementById("aiApiKey") as HTMLInputElement;
const aiPersona = document.getElementById("aiPersona") as HTMLTextAreaElement;
const aiTest = document.getElementById("aiTest") as HTMLButtonElement;
const aiTestResult = document.getElementById("aiTestResult") as HTMLElement;
const aiConfig = document.getElementById("aiConfig") as HTMLElement;
const aiKeyToggle = document.getElementById("aiKeyToggle") as HTMLButtonElement;
const factsList = document.getElementById("factsList") as HTMLUListElement;
const profileHours = document.getElementById("profileHours") as HTMLElement;

let ai: AiConfig = { ...DEFAULT_AI };

/** base_url + a model placeholder for each quick-pick provider. */
const AI_PRESETS: Record<string, { base_url: string; model: string }> = {
  ollama: { base_url: "http://localhost:11434/v1", model: "llama3.2" },
  lmstudio: { base_url: "http://localhost:1234/v1", model: "local-model" },
  openai: { base_url: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  openrouter: { base_url: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini" },
  groq: { base_url: "https://api.groq.com/openai/v1", model: "llama-3.1-8b-instant" },
};

let aiTimer: number | undefined;
/** Save AI config (debounced) + tell the chat window to re-read it. */
function persistAi(immediate = false): void {
  const flush = async () => {
    try {
      await saveAiConfig(ai);
      await emit("ai-config-updated");
      flashSaved();
    } catch (e) {
      console.error("saveAiConfig failed", e);
    }
  };
  if (aiTimer) clearTimeout(aiTimer);
  if (immediate) {
    aiTimer = undefined;
    void flush();
  } else {
    aiTimer = window.setTimeout(() => void flush(), 300);
  }
}

/** Guess which preset matches the current base_url (else "custom"). */
function presetForBaseUrl(url: string): string {
  for (const [key, p] of Object.entries(AI_PRESETS)) {
    if (p.base_url === url) return key;
  }
  return "custom";
}

/** Collapse the AI config block while the assistant is off (keeps it calm). */
function updateAiConfigVisibility(): void {
  aiConfig.classList.toggle("is-hidden", !ai.enabled);
}

function renderAi(): void {
  aiEnabled.checked = ai.enabled;
  aiBaseUrl.value = ai.base_url;
  aiModel.value = ai.model;
  aiApiKey.value = ai.api_key;
  aiPersona.value = ai.persona;
  aiPreset.value = presetForBaseUrl(ai.base_url);
  updateAiConfigVisibility();
}

/** Render the "what the cat knows" panel from the loaded productivity state. */
function renderProfile(): void {
  const hours = topHours(prod.profile.hour_focus);
  profileHours.textContent = hours.length
    ? `Jam paling produktif: ${hours.map(hourLabel).join(", ")}.`
    : "Belum cukup data jam produktif — selesaikan beberapa sesi fokus.";

  factsList.replaceChildren();
  const facts = prod.profile.facts;
  if (facts.length === 0) {
    const li = document.createElement("li");
    li.className = "todo__empty";
    li.textContent = "Belum ada catatan. Ceritakan dirimu saat ngobrol 🐾";
    factsList.appendChild(li);
    return;
  }
  facts.forEach((fact, i) => {
    const li = document.createElement("li");
    li.className = "todo";
    const text = document.createElement("span");
    text.className = "todo__text";
    text.textContent = fact;
    const del = document.createElement("button");
    del.className = "todo__del";
    del.type = "button";
    del.textContent = "✕";
    del.setAttribute("aria-label", "Lupakan fakta ini");
    del.addEventListener("click", () => {
      prod.profile.facts.splice(i, 1);
      renderProfile();
      void persistProd(true);
    });
    li.append(text, del);
    factsList.appendChild(li);
  });
}

function wireAi(): void {
  aiEnabled.addEventListener("change", () => {
    ai.enabled = aiEnabled.checked;
    updateAiConfigVisibility();
    persistAi(true);
  });
  // Reveal / hide the API key for easier pasting + verification.
  aiKeyToggle.addEventListener("click", () => {
    const reveal = aiApiKey.type === "password";
    aiApiKey.type = reveal ? "text" : "password";
    aiKeyToggle.classList.toggle("is-on", reveal);
  });
  aiPreset.addEventListener("change", () => {
    const p = AI_PRESETS[aiPreset.value];
    if (p) {
      ai.base_url = p.base_url;
      ai.model = p.model;
      renderAi();
      persistAi(true);
    }
  });
  aiBaseUrl.addEventListener("input", () => {
    ai.base_url = aiBaseUrl.value.trim();
    aiPreset.value = presetForBaseUrl(ai.base_url);
    persistAi();
  });
  aiModel.addEventListener("input", () => {
    ai.model = aiModel.value.trim();
    persistAi();
  });
  aiApiKey.addEventListener("input", () => {
    ai.api_key = aiApiKey.value;
    persistAi();
  });
  aiPersona.addEventListener("input", () => {
    ai.persona = aiPersona.value;
    persistAi();
  });
  aiTest.addEventListener("click", async () => {
    aiTestResult.className = "ai__result";
    aiTestResult.textContent = "Menghubungi…";
    aiTest.disabled = true;
    try {
      await saveAiConfig(ai); // make sure the test uses the latest fields
      await pingAi(ai);
      aiTestResult.textContent = "✓ Tersambung";
      aiTestResult.classList.add("ok");
    } catch (e) {
      aiTestResult.textContent = `✗ ${e instanceof Error ? e.message : String(e)}`;
      aiTestResult.classList.add("err");
    } finally {
      aiTest.disabled = false;
    }
  });
}
const statFocus = document.getElementById("statFocus") as HTMLElement;
const statSessions = document.getElementById("statSessions") as HTMLElement;
const statStreak = document.getElementById("statStreak") as HTMLElement;
const levelBadge = document.getElementById("levelBadge") as HTMLElement;
const levelFill = document.getElementById("levelFill") as HTMLElement;
const levelXp = document.getElementById("levelXp") as HTMLElement;
const levelHint = document.getElementById("levelHint") as HTMLElement;

/** The cat's current level, derived from lifetime XP. */
function currentLevel(): number {
  return levelProgress(prod.stats.xp).level;
}

/** Paint the level badge + XP bar, the next-unlock hint, and preset locks. */
function renderLevel(): void {
  const lp = levelProgress(prod.stats.xp);
  levelBadge.textContent = `Lv ${lp.level}`;
  levelFill.style.width = `${Math.round(lp.ratio * 100)}%`;
  levelXp.textContent = `${lp.into}/${lp.span} XP`;
  const nextLocked = CAT_STYLES.find((s) => s.unlockLevel > lp.level);
  levelHint.textContent = nextLocked
    ? `Capai Lv ${nextLocked.unlockLevel} untuk membuka "${nextLocked.name}"`
    : "Semua skin sudah terbuka! 🎉";
  applyPresetLocks();
}

/** Grey out + badge the preset swatches the cat hasn't unlocked yet. */
function applyPresetLocks(): void {
  const level = currentLevel();
  presetsGrid.querySelectorAll<HTMLElement>(".preset").forEach((el) => {
    const need = Number(el.dataset.unlock || "1");
    const locked = level < need;
    el.classList.toggle("is-locked", locked);
    const badge = el.querySelector<HTMLElement>(".preset__lock");
    if (badge) {
      badge.hidden = !locked;
      badge.textContent = locked ? `🔒 Lv ${need}` : "";
    }
  });
}

let prodTimer: number | undefined;
async function persistProd(immediate = false): Promise<void> {
  const flush = async () => {
    await saveProductivity(prod);
    await emit("productivity-updated").catch((e) => console.error("emit failed", e));
    flashSaved();
  };
  if (immediate) {
    if (prodTimer) clearTimeout(prodTimer);
    prodTimer = undefined;
    await flush();
    return;
  }
  if (prodTimer) clearTimeout(prodTimer);
  prodTimer = window.setTimeout(() => void flush(), 250);
}

function renderStats(): void {
  // Daily counters only count if they belong to today (they roll over at
  // midnight; the widget owns the authoritative reset).
  const isToday = prod.stats.day === todayStr();
  statFocus.textContent = formatDuration(isToday ? prod.stats.focus_seconds_today : 0);
  statSessions.textContent = String(isToday ? prod.stats.sessions_today : 0);
  statStreak.textContent = String(prod.stats.streak_days);
}

function renderTodos(): void {
  todoList.replaceChildren();
  if (prod.todos.length === 0) {
    const li = document.createElement("li");
    li.className = "todo__empty";
    li.textContent = "Belum ada tugas. Tambahkan satu di atas 🐾";
    todoList.appendChild(li);
    return;
  }
  for (const item of prod.todos) {
    const li = document.createElement("li");
    li.className = `todo${item.done ? " is-done" : ""}`;
    li.dataset.id = item.id;

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = item.done;
    cb.addEventListener("change", () => {
      toggleTodo(prod.todos, item.id);
      // Completing a task feeds the dashboard's per-day count + the lifetime
      // counter that drives the "task master" badge.
      if (item.done) {
        prod.stats.tasks_done_total += 1;
        if (prod.stats.day === todayStr()) prod.stats.completed_today += 1;
      }
      renderTodos();
      void persistProd();
    });

    const text = document.createElement("span");
    text.className = "todo__text";
    // Mark recurring tasks so it's clear they auto-reset.
    text.textContent = item.recurrence === "none" ? item.text : `🔁 ${item.text}`;

    // Recurrence picker: recurring items auto-uncheck on day/week rollover.
    const rec = document.createElement("select");
    rec.className = "todo__recur";
    rec.setAttribute("aria-label", "Pengulangan tugas");
    for (const [val, lbl] of [
      ["none", "Sekali"],
      ["daily", "Harian"],
      ["weekly", "Mingguan"],
    ] as [TodoRecurrence, string][]) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = lbl;
      rec.appendChild(opt);
    }
    rec.value = item.recurrence;
    rec.addEventListener("change", () => {
      item.recurrence = rec.value as TodoRecurrence;
      renderTodos();
      void persistProd(true);
    });

    const del = document.createElement("button");
    del.className = "todo__del";
    del.type = "button";
    del.textContent = "✕";
    del.setAttribute("aria-label", "Hapus tugas");
    del.addEventListener("click", () => {
      removeTodo(prod.todos, item.id);
      renderTodos();
      void persistProd();
    });

    li.append(cb, text, rec, del);
    todoList.appendChild(li);
  }
}

const badgesEl = document.getElementById("badges") as HTMLDivElement;

/** Paint the achievement grid; locked badges are greyed (read-only display). */
function renderAchievements(): void {
  const unlocked = new Set(prod.achievements);
  badgesEl.replaceChildren(
    ...ACHIEVEMENTS.map((a) => {
      const got = unlocked.has(a.id);
      const cell = document.createElement("div");
      cell.className = `badge${got ? "" : " is-locked"}`;
      cell.title = got ? a.desc : `🔒 ${a.desc}`;
      const icon = document.createElement("span");
      icon.className = "badge__icon";
      icon.textContent = got ? a.icon : "🔒";
      const name = document.createElement("span");
      name.className = "badge__name";
      name.textContent = a.name;
      cell.append(icon, name);
      return cell;
    }),
  );
}

function renderProd(): void {
  for (const [field, id] of numFields) {
    (document.getElementById(id) as HTMLInputElement).value = String(prod.settings[field]);
  }
  healthToggle.checked = prod.settings.health_reminders;
  eyeToggle.checked = prod.settings.eye_2020_enabled;
  chatterToggle.checked = prod.settings.chatter;
  summaryToggle.checked = prod.settings.daily_summary;
  suggestToggle.checked = prod.settings.smart_suggestions;
  soundEnabled.checked = prod.settings.sound_enabled;
  ambientKind.value = prod.settings.ambient_kind;
  volumeInput.value = String(Math.round(prod.settings.volume * 100));
  chimesEnabled.checked = prod.settings.chimes_enabled;
  quietHoursEnabled.checked = prod.settings.quiet_hours_enabled;
  focusMode.checked = prod.settings.focus_mode;
  afkPause.checked = prod.settings.afk_pause_enabled;
  activityTracking.checked = prod.settings.activity_tracking;
  renderLevel();
  renderStats();
  renderAchievements();
  renderTodos();
  renderProfile();
}

function wireProd(): void {
  for (const [field, id] of numFields) {
    const input = document.getElementById(id) as HTMLInputElement;
    input.addEventListener("input", () => {
      const raw = Math.round(Number(input.value) || 0);
      // Hours are 0–23; the daily goal may be 0 (off); durations are ≥ 1 min.
      const n = HOUR_FIELDS.has(field)
        ? Math.min(23, Math.max(0, raw))
        : ZERO_OK_FIELDS.has(field)
          ? Math.max(0, raw)
          : Math.max(1, raw);
      (prod.settings[field] as number) = n;
      void persistProd();
    });
  }
  const bindToggle = (el: HTMLInputElement, key: "health_reminders" | "eye_2020_enabled" | "chatter" | "daily_summary" | "smart_suggestions" | "quiet_hours_enabled" | "focus_mode" | "afk_pause_enabled" | "activity_tracking") => {
    el.addEventListener("change", () => {
      prod.settings[key] = el.checked;
      void persistProd(true);
    });
  };
  bindToggle(healthToggle, "health_reminders");
  bindToggle(eyeToggle, "eye_2020_enabled");
  bindToggle(chatterToggle, "chatter");
  bindToggle(summaryToggle, "daily_summary");
  bindToggle(suggestToggle, "smart_suggestions");
  bindToggle(quietHoursEnabled, "quiet_hours_enabled");
  bindToggle(focusMode, "focus_mode");
  bindToggle(afkPause, "afk_pause_enabled");
  bindToggle(activityTracking, "activity_tracking");
  // Sound controls (volume is 0–100 in the UI, 0–1 in state).
  soundEnabled.addEventListener("change", () => {
    prod.settings.sound_enabled = soundEnabled.checked;
    void persistProd(true);
  });
  ambientKind.addEventListener("change", () => {
    prod.settings.ambient_kind = ambientKind.value as AmbientKind;
    void persistProd(true);
  });
  volumeInput.addEventListener("input", () => {
    prod.settings.volume = Math.min(1, Math.max(0, Number(volumeInput.value) / 100));
    void persistProd();
  });
  chimesEnabled.addEventListener("change", () => {
    prod.settings.chimes_enabled = chimesEnabled.checked;
    void persistProd(true);
  });
  todoForm.addEventListener("submit", (e) => {
    e.preventDefault();
    if (addTodo(prod.todos, todoInput.value)) {
      todoInput.value = "";
      renderTodos();
      void persistProd(true);
    }
  });
  // Autostart is OS-level state (not in productivity.json) — drive the plugin
  // directly and re-sync the checkbox if the call fails.
  autostartToggle.addEventListener("change", async () => {
    try {
      if (autostartToggle.checked) await enableAutostart();
      else await disableAutostart();
    } catch (e) {
      console.error("autostart toggle failed", e);
      autostartToggle.checked = await isAutostartEnabled().catch(() => false);
    }
  });
}

// ------------------------------------------------------------------ //
// Bootstrap
// ------------------------------------------------------------------ //

wireTabs();
buildPresets();
wireProd();
wireAi();

document.getElementById("openStats")!.addEventListener("click", () => {
  void invoke("open_stats").catch((e) => console.error("open_stats failed", e));
});

(async () => {
  try {
    config = await invoke<PetConfig>("get_config");
  } catch (e) {
    console.error("get_config failed; using defaults", e);
  }
  render();

  prod = await loadProductivity();
  renderProd();

  ai = await loadAiConfig();
  renderAi();

  // Reflect the real autostart state (separate from productivity.json).
  autostartToggle.checked = await isAutostartEnabled().catch(() => false);
})();

/**
 * statsview.ts
 * ------------
 * Drives the standalone "Statistik" dashboard window. Pure read-only view over
 * the persisted `ProductivityState`: lifetime totals, a daily focus bar chart,
 * a GitHub-style activity calendar, and a productive-hours heatmap. No chart
 * libraries — bars are drawn on a canvas, the rest is DOM/CSS.
 *
 * Re-reads + re-renders on the shared `productivity-updated` event and whenever
 * the window regains focus (the data is owned by the widget).
 */

import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  type ProductivityState,
  type DayStat,
  loadProductivity,
  todayStr,
  formatDuration,
} from "./productivity";
import { levelProgress } from "./progress";
import { topHours, hourLabel } from "./profile";

const totalsEl = document.getElementById("totals") as HTMLDivElement;
const levelLabel = document.getElementById("levelLabel") as HTMLSpanElement;
const xpLabel = document.getElementById("xpLabel") as HTMLSpanElement;
const xpFill = document.getElementById("xpFill") as HTMLDivElement;
const barChart = document.getElementById("barChart") as HTMLCanvasElement;
const barEmpty = document.getElementById("barEmpty") as HTMLParagraphElement;
const rangeSeg = document.getElementById("rangeSeg") as HTMLDivElement;
const calEl = document.getElementById("cal") as HTMLDivElement;
const hoursEl = document.getElementById("hours") as HTMLDivElement;
const hoursTop = document.getElementById("hoursTop") as HTMLParagraphElement;
const appsEl = document.getElementById("apps") as HTMLDivElement;
const appsEmpty = document.getElementById("appsEmpty") as HTMLParagraphElement;

let state: ProductivityState | null = null;
let range = 7;

// ------------------------------------------------------------------ //
// Date helpers (local calendar, mirrors productivity.ts conventions)
// ------------------------------------------------------------------ //

/** Local `YYYY-MM-DD` for `n` days before today (n=0 → today). */
function dayOffset(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return todayStr(d);
}

/** Build a date → focus_seconds (and sessions) map from history + today. */
function buildDayMap(s: ProductivityState): Map<string, DayStat> {
  const map = new Map<string, DayStat>();
  for (const d of s.history) map.set(d.date, d);
  // Today isn't in history yet — fold the live counters in.
  const today = todayStr();
  if (s.stats.day === today) {
    map.set(today, {
      date: today,
      focus_seconds: s.stats.focus_seconds_today,
      sessions: s.stats.sessions_today,
      completed_todos: s.stats.completed_today,
      apps: s.app_today ?? {},
    });
  }
  return map;
}

/** Longest run of consecutive days that had ≥1 session (best streak ever). */
function bestStreak(map: Map<string, DayStat>): number {
  const active = new Set(
    [...map.values()].filter((d) => d.sessions > 0).map((d) => d.date),
  );
  let best = 0;
  for (const date of active) {
    // Only start counting from the beginning of a run.
    const prev = prevDate(date);
    if (active.has(prev)) continue;
    let len = 0;
    let cur: string | null = date;
    while (cur && active.has(cur)) {
      len++;
      cur = nextDate(cur);
    }
    best = Math.max(best, len);
  }
  return best;
}

function prevDate(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(y, (m ?? 1) - 1, d ?? 1);
  date.setDate(date.getDate() - 1);
  return todayStr(date);
}
function nextDate(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(y, (m ?? 1) - 1, d ?? 1);
  date.setDate(date.getDate() + 1);
  return todayStr(date);
}

// ------------------------------------------------------------------ //
// Renderers
// ------------------------------------------------------------------ //

function renderTotals(s: ProductivityState, map: Map<string, DayStat>): void {
  // Focus total is summed over the retained window (history + today); the
  // session count is exact (lifetime counter), hence the "(90 hr)" label.
  const windowFocus = [...map.values()].reduce((sum, d) => sum + d.focus_seconds, 0);
  const lp = levelProgress(s.stats.xp);

  const stats: Array<[string, string]> = [
    [formatDuration(windowFocus), "Total fokus (90 hr)"],
    [String(s.stats.sessions_total), "Sesi (total)"],
    [`${bestStreak(map)} hr`, "Streak terbaik"],
    [`${s.stats.streak_days} hr`, "Streak sekarang"],
  ];
  if (s.settings.daily_goal_sessions > 0) {
    stats.push([
      `${s.stats.sessions_today}/${s.settings.daily_goal_sessions}`,
      "Target hari ini",
    ]);
  }
  totalsEl.replaceChildren(
    ...stats.map(([val, label]) => {
      const box = document.createElement("div");
      box.className = "stat";
      const v = document.createElement("div");
      v.className = "stat__val";
      v.textContent = val;
      const l = document.createElement("div");
      l.className = "stat__label";
      l.textContent = label;
      box.append(v, l);
      return box;
    }),
  );

  levelLabel.textContent = `Level ${lp.level}`;
  xpLabel.textContent = `${lp.into} / ${lp.span} XP`;
  xpFill.style.width = `${Math.round(lp.ratio * 100)}%`;
}

function renderBars(map: Map<string, DayStat>): void {
  const days: { date: string; secs: number }[] = [];
  for (let i = range - 1; i >= 0; i--) {
    const date = dayOffset(i);
    days.push({ date, secs: map.get(date)?.focus_seconds ?? 0 });
  }
  const max = Math.max(0, ...days.map((d) => d.secs));
  barEmpty.hidden = max > 0;

  // Crisp canvas: size the backing store to the displayed pixels.
  const dpr = window.devicePixelRatio || 1;
  const cssW = barChart.clientWidth || 480;
  const cssH = 160;
  barChart.width = Math.round(cssW * dpr);
  barChart.height = Math.round(cssH * dpr);
  const ctx = barChart.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  if (max <= 0) return;

  const pad = 18;
  const usableH = cssH - pad;
  const gap = range > 14 ? 2 : 5;
  const barW = (cssW - gap * (days.length - 1)) / days.length;
  const grad = ctx.createLinearGradient(0, 0, 0, usableH);
  grad.addColorStop(0, "#ff9ec4");
  grad.addColorStop(1, "#8ed0ff");

  days.forEach((d, i) => {
    const h = max > 0 ? (d.secs / max) * (usableH - 4) : 0;
    const x = i * (barW + gap);
    const y = usableH - h;
    ctx.fillStyle = d.secs > 0 ? grad : "#34344a";
    const r = Math.min(3, barW / 2);
    roundRect(ctx, x, d.secs > 0 ? y : usableH - 2, barW, d.secs > 0 ? h : 2, r);
    ctx.fill();
  });

  // Max-value label.
  ctx.fillStyle = "#aaaac4";
  ctx.font = "11px system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.fillText(`maks ${formatDuration(max)}`, 0, cssH - 4);
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Map focus seconds to a 0–4 intensity bucket for the calendar. */
function intensity(secs: number): number {
  if (secs <= 0) return 0;
  const mins = secs / 60;
  if (mins < 25) return 1;
  if (mins < 75) return 2;
  if (mins < 150) return 3;
  return 4;
}

function renderCalendar(map: Map<string, DayStat>): void {
  const weeks = 12;
  const totalDays = weeks * 7;
  // Align so the last column ends on today; fill column-major (rows = weekday).
  const todayDow = new Date().getDay(); // 0=Sun … 6=Sat
  const cells: HTMLElement[] = [];
  // Start so that the grid's last cell is today. grid-auto-flow:column fills
  // top→bottom, left→right, i.e. by week. We want chronological order.
  const start = totalDays - 1 - todayDow; // days back to the first Sunday shown
  for (let i = start; i > start - totalDays; i--) {
    const cell = document.createElement("span");
    cell.className = "cell";
    if (i < 0) {
      // Future days in the current (partial) week — blank.
      cell.style.visibility = "hidden";
      cells.push(cell);
      continue;
    }
    const date = dayOffset(i);
    const d = map.get(date);
    const secs = d?.focus_seconds ?? 0;
    cell.dataset.level = String(intensity(secs));
    cell.title =
      secs > 0
        ? `${date}: ${formatDuration(secs)}, ${d?.sessions ?? 0} sesi`
        : `${date}: tidak ada fokus`;
    cells.push(cell);
  }
  calEl.replaceChildren(...cells);
}

function renderHours(s: ProductivityState): void {
  const hf = s.profile.hour_focus;
  const max = Math.max(0, ...hf);
  const top = new Set(topHours(hf, 3));
  const cells = hf.map((secs, hour) => {
    const cell = document.createElement("div");
    cell.className = "hour";
    if (top.has(hour) && secs > 0) cell.classList.add("is-top");
    const ratio = max > 0 ? secs / max : 0;
    // Tint the cell by intensity (accent at full).
    cell.style.background =
      secs > 0 ? `rgba(255, 158, 196, ${0.18 + ratio * 0.7})` : "var(--panel-2)";
    cell.textContent = String(hour);
    cell.title = `${hourLabel(hour)}: ${formatDuration(secs)}`;
    return cell;
  });
  hoursEl.replaceChildren(...cells);

  const tops = topHours(hf, 3);
  hoursTop.textContent = tops.length
    ? `Paling produktif: ${tops.map(hourLabel).join(", ")}`
    : "Belum cukup data untuk menentukan jam produktif.";
}

/** Per-app focus-time breakdown over the active range (top apps, DOM bars). */
function renderApps(map: Map<string, DayStat>): void {
  // Sum each app's focus seconds across every day in the selected range.
  const totals = new Map<string, number>();
  for (let i = range - 1; i >= 0; i--) {
    const apps = map.get(dayOffset(i))?.apps;
    if (!apps) continue;
    for (const [app, secs] of Object.entries(apps)) {
      totals.set(app, (totals.get(app) ?? 0) + secs);
    }
  }
  const sorted = [...totals.entries()]
    .filter(([, secs]) => secs > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);
  appsEmpty.hidden = sorted.length > 0;

  const max = Math.max(0, ...sorted.map(([, secs]) => secs));
  appsEl.replaceChildren(
    ...sorted.map(([app, secs]) => {
      const row = document.createElement("div");
      row.className = "approw";
      const name = document.createElement("span");
      name.className = "approw__name";
      name.textContent = app;
      name.title = app;
      const track = document.createElement("div");
      track.className = "approw__track";
      const fill = document.createElement("div");
      fill.className = "approw__fill";
      fill.style.width = `${max > 0 ? Math.round((secs / max) * 100) : 0}%`;
      track.appendChild(fill);
      const val = document.createElement("span");
      val.className = "approw__val";
      val.textContent = formatDuration(secs);
      row.append(name, track, val);
      return row;
    }),
  );
}

// ------------------------------------------------------------------ //
// Refresh
// ------------------------------------------------------------------ //

async function refresh(): Promise<void> {
  state = await loadProductivity();
  const map = buildDayMap(state);
  renderTotals(state, map);
  renderBars(map);
  renderApps(map);
  renderCalendar(map);
  renderHours(state);
}

rangeSeg.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest("button[data-range]") as HTMLButtonElement | null;
  if (!btn) return;
  range = Number(btn.dataset.range);
  rangeSeg.querySelectorAll("button").forEach((b) => b.classList.toggle("is-active", b === btn));
  const map = state ? buildDayMap(state) : new Map();
  renderBars(map);
  renderApps(map);
});

void listen("productivity-updated", () => void refresh());
void getCurrentWindow().onFocusChanged(({ payload: focused }) => {
  if (focused) void refresh();
});
// Re-draw the canvas crisply if the window is resized.
window.addEventListener("resize", () => {
  if (state) renderBars(buildDayMap(state));
});

void refresh();

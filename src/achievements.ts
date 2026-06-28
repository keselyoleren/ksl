/**
 * achievements.ts
 * ---------------
 * Pure, data-driven achievement definitions + evaluation. No DOM / no IPC.
 *
 * `evaluate(state, ctx?)` returns the ids that *should* be unlocked given the
 * current `ProductivityState` (and an optional trigger context, e.g. the hour a
 * session completed). The widget diffs this against the persisted
 * `state.achievements` to decide what to newly celebrate — so this module never
 * mutates state and an achievement fires its celebration exactly once.
 *
 * Adding a new badge = append one entry to `ACHIEVEMENTS`.
 */

import type { ProductivityState } from "./productivity";
import { levelForXp } from "./progress";

/** Extra context available at evaluation time (only set on some triggers). */
export interface AchieveCtx {
  /** Local hour (0–23) of the triggering event (e.g. session complete). */
  hour?: number;
}

export interface Achievement {
  id: string;
  name: string;
  desc: string;
  icon: string;
  /** True when this achievement's condition is met. */
  test(state: ProductivityState, ctx: AchieveCtx): boolean;
}

export const ACHIEVEMENTS: Achievement[] = [
  {
    id: "first_session",
    name: "Langkah Pertama",
    desc: "Selesaikan sesi fokus pertamamu.",
    icon: "🌱",
    test: (s) => s.stats.sessions_total >= 1,
  },
  {
    id: "sessions_10",
    name: "Pemanasan",
    desc: "Selesaikan 10 sesi fokus.",
    icon: "🔥",
    test: (s) => s.stats.sessions_total >= 10,
  },
  {
    id: "sessions_100",
    name: "Ahli Fokus",
    desc: "Selesaikan 100 sesi fokus.",
    icon: "💯",
    test: (s) => s.stats.sessions_total >= 100,
  },
  {
    id: "streak_7",
    name: "Seminggu Penuh",
    desc: "Pertahankan streak 7 hari.",
    icon: "📅",
    test: (s) => s.stats.streak_days >= 7,
  },
  {
    id: "streak_30",
    name: "Sebulan Konsisten",
    desc: "Pertahankan streak 30 hari.",
    icon: "🏆",
    test: (s) => s.stats.streak_days >= 30,
  },
  {
    id: "night_owl",
    name: "Burung Hantu",
    desc: "Fokus larut malam (23.00–05.00).",
    icon: "🦉",
    test: (_s, ctx) => ctx.hour !== undefined && (ctx.hour >= 23 || ctx.hour < 5),
  },
  {
    id: "early_bird",
    name: "Bangun Pagi",
    desc: "Fokus pagi-pagi sekali (05.00–07.00).",
    icon: "🐦",
    test: (_s, ctx) => ctx.hour !== undefined && ctx.hour >= 5 && ctx.hour < 8,
  },
  {
    id: "task_master",
    name: "Tukang Beres",
    desc: "Selesaikan 10 tugas.",
    icon: "✅",
    test: (s) => s.stats.tasks_done_total >= 10,
  },
  {
    id: "level_5",
    name: "Naik Kelas",
    desc: "Capai level 5.",
    icon: "⭐",
    test: (s) => levelForXp(s.stats.xp) >= 5,
  },
  {
    id: "level_10",
    name: "Bintang Produktif",
    desc: "Capai level 10.",
    icon: "🌟",
    test: (s) => levelForXp(s.stats.xp) >= 10,
  },
];

/** Ids of all achievements whose condition is currently met. */
export function evaluate(state: ProductivityState, ctx: AchieveCtx = {}): string[] {
  return ACHIEVEMENTS.filter((a) => a.test(state, ctx)).map((a) => a.id);
}

/** Look up a definition by id (for display / celebration). */
export function achievementById(id: string): Achievement | undefined {
  return ACHIEVEMENTS.find((a) => a.id === id);
}

/**
 * dialog.ts
 * ---------
 * All of the cat's lines + the context logic behind them, in one pure module
 * (no DOM, no IPC) so `main.ts` stays a thin wiring layer and the copy is easy
 * to grow. Most generators draw from a pool via `pick()`, which avoids
 * repeating the previous line so the cat doesn't sound like a broken record.
 */

import { type ProductivityStats, formatDuration } from "./productivity";

export type PartOfDay = "pagi" | "siang" | "sore" | "malam" | "larut";

/** Coarse part of the day from the local clock. */
export function partOfDay(d: Date = new Date()): PartOfDay {
  const h = d.getHours();
  if (h >= 5 && h < 11) return "pagi";
  if (h >= 11 && h < 15) return "siang";
  if (h >= 15 && h < 19) return "sore";
  if (h >= 19 && h < 23) return "malam";
  return "larut";
}

// Remember the last index shown per pool key so repeats are avoided.
const lastIndex: Record<string, number> = {};

/** Pick a line from `pool`, avoiding the one shown last for this `key`. */
function pick(key: string, pool: string[]): string {
  if (pool.length === 1) return pool[0];
  let i = Math.floor(Math.random() * pool.length);
  if (i === lastIndex[key]) i = (i + 1) % pool.length;
  lastIndex[key] = i;
  return pool[i];
}

// ------------------------------------------------------------------ //
// Contextual generators
// ------------------------------------------------------------------ //

const GREET: Record<PartOfDay, string[]> = {
  pagi: ["Selamat pagi! Siap produktif? ☀️", "Pagi! Mulai hari dengan satu sesi yuk 🐾"],
  siang: ["Selamat siang! Tetap semangat ya 🌤️", "Siang! Jangan lupa istirahat sejenak 🐱"],
  sore: ["Selamat sore! Masih ada waktu untuk fokus 🌇", "Sore yang produktif, ayo lanjut! 🐾"],
  malam: ["Selamat malam! Pelan-pelan saja ya 🌙", "Malam! Sisakan tenaga buat istirahat 🐱"],
  larut: ["Sudah larut, jangan begadang ya 🌙", "Masih terjaga? Jaga kesehatan dulu 🐾"],
};

/** Greeting shown once on launch; mentions the streak if one is running. */
export function greeting(stats: ProductivityStats, name?: string): string {
  const base = pick("greet", GREET[partOfDay()]);
  const lead = name ? `${name} di sini! ` : "";
  const head = `${lead}${base}`;
  if (stats.streak_days >= 2) {
    return `${head} Streak ${stats.streak_days} hari — pertahankan! 🔥`;
  }
  return head;
}

export function focusStart(): string {
  return pick("focusStart", [
    "Ayo fokus! Semangat 🍅",
    "Waktunya fokus — aku temani 🐾",
    "Mode fokus aktif. Kamu pasti bisa! 💪",
    "Satu sesi penuh, yuk mulai 🍅",
  ]);
}

export function sessionDone(long: boolean): string {
  return long
    ? pick("doneLong", [
        "Kerja bagus! Saatnya istirahat panjang 🛋️",
        "Hebat, sudah beberapa sesi! Rehat lebih lama ya 🌿",
      ])
    : pick("doneShort", [
        "Kerja bagus — istirahat sebentar 🐾",
        "Satu sesi beres! Tarik napas dulu 😌",
        "Mantap! Rehat sejenak, lalu lanjut 🍵",
      ]);
}

export function breakResume(): string {
  return pick("resume", [
    "Istirahat selesai — fokus lagi! 🍅",
    "Sudah segar? Ayo lanjut 💪",
    "Balik ke mode fokus, semangat! 🐾",
  ]);
}

export function streakMilestone(streak: number): string {
  return pick("milestone", [
    `🔥 Streak ${streak} hari! Pertahankan ya!`,
    `Keren, ${streak} hari beruntun! 🎉`,
  ]);
}

export function waterReminder(): string {
  return pick("water", [
    "Minum air dulu yuk 💧",
    "Jangan lupa hidrasi ya 💧",
    "Seteguk air biar tetap segar 🐾",
  ]);
}

export function eyeReminder(): string {
  return pick("eye", [
    "Istirahatkan mata 20 detik — lihat jauh 👀",
    "Aturan 20-20-20: alihkan pandangan sebentar 👀",
  ]);
}

export function suggestFocus(): string {
  return pick("suggest", [
    "Lagi semangat ngetik nih — mulai sesi fokus? 🍅",
    "Mumpung fokus, jalankan Pomodoro yuk 🐾",
    "Kelihatannya kamu lagi 'in the zone'. Mulai timer? ⏱️",
  ]);
}

export function streakProtect(streak: number): string {
  return pick("protect", [
    `Streak ${streak} hari belum aman — satu sesi lagi yuk! 🔥`,
    `Jangan putus streak ${streak} harimu, ayo fokus sebentar 🐾`,
  ]);
}

export function lateNight(): string {
  return pick("late", [
    "Sudah larut malam — istirahat ya, jangan paksakan 🌙",
    "Jam segini? Jaga kesehatan, tidur yang cukup 😴",
  ]);
}

/** Level-up shout, optionally naming the skin(s) just unlocked. */
export function levelUp(level: number, unlockedNames: string[]): string {
  if (unlockedNames.length > 0) {
    return `🎉 Naik ke Level ${level}! Skin baru terbuka: ${unlockedNames.join(", ")} 🐱`;
  }
  return pick("levelUp", [
    `🎉 Naik ke Level ${level}! Makin jago fokusnya 💪`,
    `Level ${level} tercapai! Pertahankan ya 🔥`,
  ]);
}

/** End-of-day recap from today's stats. */
export function dailySummary(stats: ProductivityStats, name?: string): string {
  const focus = formatDuration(stats.focus_seconds_today);
  const sessions = stats.sessions_today;
  const streak = stats.streak_days;
  const tag = name ? `${name} · ` : "";
  if (sessions === 0) {
    return `${tag}Belum ada sesi fokus hari ini. Mulai satu, yuk? 🐾`;
  }
  const cheer = sessions >= 4 ? "🎉" : "🔥";
  return `${tag}Hari ini: fokus ${focus} · ${sessions} sesi · streak ${streak} hari ${cheer}`;
}

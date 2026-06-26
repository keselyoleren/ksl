/**
 * profile.ts
 * ----------
 * Pure personalization helpers: turn what the cat has learned (usage habits +
 * chat-derived facts) into a system prompt, summarize productive hours, and
 * extract `[[remember: …]]` notes from AI replies. No DOM / no IPC.
 */

import { type ProductivityState, formatDuration, todayStr } from "./productivity";
import { type AiConfig } from "./ai";
import { levelProgress } from "./progress";
import { resolvePetName } from "./petName";

/** Cap on stored facts so the profile (and prompt) stays bounded. */
export const MAX_FACTS = 30;

/** Built-in persona used when the user hasn't written their own. */
const DEFAULT_PERSONA =
  "Kamu adalah peliharaan digital yang menemani pengguna bekerja. " +
  "Kepribadianmu hangat, suportif, sedikit jenaka, dan ringkas. Kamu peduli pada " +
  "produktivitas dan kesehatan pengguna (fokus, istirahat, streak). Jawab dalam Bahasa " +
  "Indonesia yang santai. Jangan bertele-tele.";

/** Hours (0-23) with the most accumulated focus, most-productive first. */
export function topHours(hourFocus: number[], n = 3): number[] {
  return hourFocus
    .map((secs, hour) => ({ hour, secs }))
    .filter((h) => h.secs > 0)
    .sort((a, b) => b.secs - a.secs)
    .slice(0, n)
    .map((h) => h.hour);
}

/** "08:00–09:00" label for an hour bucket. */
export function hourLabel(hour: number): string {
  const pad = (h: number) => String(h).padStart(2, "0");
  return `${pad(hour)}:00–${pad((hour + 1) % 24)}:00`;
}

/**
 * Compile the system prompt: persona + a compact, human-readable summary of
 * everything the cat knows, so replies are personalized to this user.
 */
export function buildSystemPrompt(ai: AiConfig, state: ProductivityState, petName?: string): string {
  const base = ai.persona.trim() || DEFAULT_PERSONA;
  // Always give the pet its name (custom, or the global default) so it
  // introduces itself accordingly.
  const name = resolvePetName(petName);
  const persona = `Namamu adalah ${name}. ${base}`;
  const { stats, todos, profile } = state;

  const lines: string[] = [persona, "", "Konteks tentang pengguna (jangan dibacakan ulang mentah-mentah):"];

  const isToday = stats.day === todayStr();
  lines.push(`- Streak fokus: ${stats.streak_days} hari.`);
  lines.push(`- Level ${name}: ${levelProgress(stats.xp).level}.`);
  if (isToday) {
    lines.push(
      `- Hari ini: fokus ${formatDuration(stats.focus_seconds_today)}, ${stats.sessions_today} sesi.`,
    );
  }

  const hours = topHours(profile.hour_focus);
  if (hours.length) {
    lines.push(`- Jam paling produktif: ${hours.map(hourLabel).join(", ")}.`);
  }

  const openTodos = todos.filter((t) => !t.done).map((t) => t.text);
  if (openTodos.length) {
    lines.push(`- Tugas yang belum selesai: ${openTodos.slice(0, 8).join("; ")}.`);
  }

  if (profile.facts.length) {
    lines.push("- Yang kamu ingat tentang pengguna:");
    for (const f of profile.facts) lines.push(`  • ${f}`);
  }

  lines.push(
    "",
    "Jika pengguna menyebut fakta/preferensi durabel tentang dirinya yang layak diingat " +
      "(mis. jam kerja, target, kebiasaan), tulis SATU baris terpisah berformat " +
      "[[remember: ...]] berisi fakta itu. Baris itu akan disimpan dan disembunyikan dari pengguna.",
  );

  return lines.join("\n");
}

export interface MemoryExtraction {
  /** Reply text with any `[[remember: …]]` lines stripped out. */
  clean: string;
  /** Facts the model asked to remember. */
  facts: string[];
}

/** Pull `[[remember: …]]` notes out of an AI reply (case-insensitive). */
export function extractMemory(reply: string): MemoryExtraction {
  const facts: string[] = [];
  const re = /\[\[\s*remember\s*:\s*([^\]]+?)\s*\]\]/gi;
  const clean = reply
    .replace(re, (_m, fact: string) => {
      const f = fact.trim();
      if (f) facts.push(f);
      return "";
    })
    // Tidy up blank lines the removal may have left behind.
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { clean, facts };
}

/** Add facts to a list, trimmed + deduped (case-insensitive), capped. */
export function mergeFacts(existing: string[], incoming: string[]): string[] {
  const out = [...existing];
  const seen = new Set(existing.map((f) => f.toLowerCase()));
  for (const raw of incoming) {
    const f = raw.trim();
    if (f && !seen.has(f.toLowerCase())) {
      out.push(f);
      seen.add(f.toLowerCase());
    }
  }
  return out.slice(-MAX_FACTS);
}

/**
 * progress.ts
 * -----------
 * Pure level/XP math for the gamification layer. Lifetime XP lives in
 * `ProductivityStats.xp`; level is *derived* from it (never stored), so there's
 * no second source of truth to keep in sync.
 *
 * Curve: each level-up costs a bit more than the last. Reaching level L needs a
 * cumulative `25 * (L-1) * L` XP → 0, 50, 150, 300, 500, … The step from L to
 * L+1 is `50 * L`. With ~25 XP per focus session that's roughly two sessions
 * for the first level, scaling up gently after.
 */

/** Cumulative XP required to *reach* `level` (level 1 = 0 XP). */
export function xpForLevel(level: number): number {
  const l = Math.max(1, level);
  return 25 * (l - 1) * l;
}

/** Current level for a given lifetime XP total. */
export function levelForXp(xp: number): number {
  let level = 1;
  while (xpForLevel(level + 1) <= xp) level++;
  return level;
}

export interface LevelProgress {
  level: number;
  /** XP earned into the current level. */
  into: number;
  /** XP needed to span the current level (into/span = bar fill). */
  span: number;
  /** 0..1 progress toward the next level. */
  ratio: number;
}

export function levelProgress(xp: number): LevelProgress {
  const level = levelForXp(xp);
  const base = xpForLevel(level);
  const span = xpForLevel(level + 1) - base; // == 50 * level
  const into = xp - base;
  return { level, into, span, ratio: span > 0 ? into / span : 0 };
}

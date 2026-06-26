/**
 * catStyles.ts
 * ------------
 * Unifies the two kinds of cat appearance the widget can use:
 *
 *   1. Generated palettes (`pixelArt.ts`) — drawn on a canvas, so the cursor
 *      can track movable pupils overlaid on top (`tracksEyes: true`).
 *   2. Image styles — pre-rendered sprite frames bundled as PNGs (e.g. the
 *      classic Bongo Cat). These already have a face baked in, so the pupil
 *      overlay is disabled (`tracksEyes: false`).
 *
 * Both expose the same `{ idle, typing: [a, b] }` shape, so the rest of the
 * app treats them identically.
 */

import {
  FACE,
  PRESETS,
  generateSkins,
  type GeneratedSkins,
  type Preset,
} from "./pixelArt";

/**
 * Where to place the cursor-tracking pupils for a given style, expressed in
 * that style's own art grid (`grid` units square). Both the generated cats
 * (64-grid) and the Bongo PNG (480-grid) describe their eyes this way, so the
 * frontend can build one overlay for either.
 */
export interface EyeSpec {
  /** Edge length of the art's coordinate space (square). */
  grid: number;
  /** Eye centres, in grid units. */
  eyes: { x: number; y: number }[];
  /** Eye-socket box edge (grid units) — also the mask size, if any. */
  box: number;
  /** Pupil edge (grid units). */
  pupil: number;
  /** Max pupil travel toward the cursor, per axis (grid units). */
  travel: number;
  /** Round pupil (drawn cats) vs. square pixel pupil (Bongo). */
  round: boolean;
  /** Optional backing colour painted behind the pupil to hide baked-in
   *  eyes (the Bongo PNG has solid dots we cover with the white face). */
  mask?: string;
}

// Bundled Bongo Cat frames (Vite returns each as a URL string).
// idle = both paws resting; left/right = paws bonging alternately.
import bongoIdle from "./assets/bongo_idle.png";
import bongoLeft from "./assets/bongo_left.png";
import bongoRight from "./assets/bongo_right.png";

export interface CatStyle {
  id: string;
  name: string;
  /** Whether to overlay cursor-tracking pupils. */
  tracksEyes: boolean;
  /** Pupil colour for the overlay, when `tracksEyes`. */
  eyeColor?: string;
  /** Pupil placement/size for the overlay, when `tracksEyes`. */
  eyeSpec?: EyeSpec;
  /** Frames for the live widget. */
  skins(): GeneratedSkins;
  /** Frames for static thumbnails (eyes baked in for generated cats). */
  preview(): GeneratedSkins;
}

/** Wrap a generated palette preset as a CatStyle. */
function generatedStyle(p: Preset): CatStyle {
  return {
    id: p.id,
    name: p.name,
    tracksEyes: true,
    eyeColor: p.palette.eye,
    // Reproduce the original drawn-cat pupils: pupil fills its socket and
    // can travel up to one radius toward the cursor (round, no mask).
    eyeSpec: {
      grid: FACE.size,
      eyes: FACE.eyes.map((e) => ({ x: e.x, y: e.y })),
      box: FACE.eyeRadius * 2 + 1,
      pupil: FACE.eyeRadius * 2 + 1,
      travel: FACE.eyeRadius,
      round: true,
    },
    skins: () => generateSkins(p.palette, false),
    preview: () => generateSkins(p.palette, true),
  };
}

/**
 * The classic Bongo Cat — pre-rendered sprite frames. Its eyes are solid
 * black dots baked into the PNG; we cover each with a white mask (the face is
 * pure white there) and overlay a movable black pupil so only the eyes track
 * the cursor while the body stays put. Coordinates are in the 480px art grid.
 */
const bongoStyle: CatStyle = {
  id: "bongo",
  name: "Bongo Cat",
  tracksEyes: true,
  eyeColor: "#202020",
  eyeSpec: {
    grid: 480,
    eyes: [
      { x: 134, y: 224 },
      { x: 284, y: 240 },
    ],
    box: 32,
    pupil: 28,
    travel: 6,
    round: false,
    mask: "#ffffff",
  },
  skins: () => ({ idle: bongoIdle, typing: [bongoLeft, bongoRight] }),
  // Thumbnails: no live overlay, so keep the baked-in eyes visible.
  preview: () => ({ idle: bongoIdle, typing: [bongoLeft, bongoRight] }),
};

/** All selectable styles. Bongo is first — it's also the default (see below). */
export const CAT_STYLES: CatStyle[] = [bongoStyle, ...PRESETS.map(generatedStyle)];

/**
 * Look up a style by id. An unset/unknown id falls back to the first style
 * (Bongo Cat), so that's what a fresh install shows.
 */
export function catStyleById(id: string | null | undefined): CatStyle {
  return CAT_STYLES.find((s) => s.id === id) ?? CAT_STYLES[0];
}

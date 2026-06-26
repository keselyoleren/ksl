/**
 * mochiArt.ts
 * -----------
 * Generates the "Mochi" cat — the chubby cream pixel kitten with pink ears,
 * peach blush, big square eyes and two little paws (the character the user
 * asked for). Like `pixelArt.ts` it draws each frame pixel-by-pixel onto a
 * small offscreen canvas (hard 1px squares, no anti-aliasing) and exports a
 * PNG data-URL, so the rest of the app treats it like any other sprite.
 *
 * The eyes are drawn as plain white boxes here — the movable black pupils are
 * a DOM overlay (`#eyes`, see `catStyles.ts` `eyeSpec`) so only the pupils
 * track the cursor while the body stays put. Static previews bake a centred
 * pupil in so the thumbnail isn't eyeless.
 *
 * Frames:
 *   idle  -> both paws resting
 *   left  -> left paw lifted (tapping)
 *   right -> right paw lifted
 */

const SIZE = 64;

/** Every colour the Mochi cat needs. */
const COL = {
  outline: "#2b2620",
  body: "#fdf4e3",
  shade: "#f5ead2",
  earPink: "#f6b6cf",
  cheek: "#f4a368",
  nose: "#caa07e",
  white: "#ffffff",
} as const;

type Ctx = CanvasRenderingContext2D;

function makeCtx(): Ctx {
  const canvas = document.createElement("canvas");
  canvas.width = SIZE;
  canvas.height = SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D canvas context unavailable");
  ctx.imageSmoothingEnabled = false;
  return ctx;
}

/** Plot a single hard pixel. */
function px(ctx: Ctx, x: number, y: number, color: string): void {
  ctx.fillStyle = color;
  ctx.fillRect(Math.round(x), Math.round(y), 1, 1);
}

/** Rounded-rectangle fill using a signed-distance test (crisp, no AA). */
function roundRect(ctx: Ctx, x: number, y: number, w: number, h: number, r: number, color: string): void {
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      // Clamp the pixel centre into the inner box [r, w-r]; if it's within r of
      // that clamped point, it's inside the rounded rect.
      const cx = Math.min(Math.max(i + 0.5, r), w - r);
      const cy = Math.min(Math.max(j + 0.5, r), h - r);
      const dx = i + 0.5 - cx;
      const dy = j + 0.5 - cy;
      if (dx * dx + dy * dy <= r * r) px(ctx, x + i, y + j, color);
    }
  }
}

/** Rounded rect with a 1px outline ring (outline drawn first, fill on top). */
function roundRectOutlined(ctx: Ctx, x: number, y: number, w: number, h: number, r: number, fill: string): void {
  roundRect(ctx, x - 1, y - 1, w + 2, h + 2, r + 1, COL.outline);
  roundRect(ctx, x, y, w, h, r, fill);
}

/** Filled triangle via edge-function test. */
function tri(ctx: Ctx, x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, color: string): void {
  const minX = Math.floor(Math.min(x0, x1, x2));
  const maxX = Math.ceil(Math.max(x0, x1, x2));
  const minY = Math.floor(Math.min(y0, y1, y2));
  const maxY = Math.ceil(Math.max(y0, y1, y2));
  const edge = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) =>
    (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const pxc = x + 0.5;
      const pyc = y + 0.5;
      const d1 = edge(x0, y0, x1, y1, pxc, pyc);
      const d2 = edge(x1, y1, x2, y2, pxc, pyc);
      const d3 = edge(x2, y2, x0, y0, pxc, pyc);
      const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
      const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
      if (!(hasNeg && hasPos)) px(ctx, x, y, color);
    }
  }
}

/** Filled ellipse (crisp). */
function ellipse(ctx: Ctx, cx: number, cy: number, rx: number, ry: number, color: string): void {
  for (let y = -ry; y <= ry; y++) {
    for (let x = -rx; x <= rx; x++) {
      if ((x * x) / (rx * rx) + (y * y) / (ry * ry) <= 1) px(ctx, cx + x, cy + y, color);
    }
  }
}

/** An outlined white paw (little oval foot) centred at (cx, cy). */
function paw(ctx: Ctx, cx: number, cy: number): void {
  ellipse(ctx, cx, cy, 6, 4, COL.outline);
  ellipse(ctx, cx, cy, 5, 3, COL.white);
}

/** A chunky pink ear with the apex pointing up, centred horizontally on `cx`.
 *  The head disc is drawn over the base afterwards, leaving a clean pink tip. */
function ear(ctx: Ctx, cx: number): void {
  tri(ctx, cx, 2, cx - 9, 21, cx + 9, 21, COL.outline);
  tri(ctx, cx, 6, cx - 6, 20, cx + 6, 20, COL.earPink);
}

const EYE = { lx: 22, rx: 34, y: 26, w: 8, h: 11, r: 3 } as const;

/** Eye centres + pupil geometry, in the 64px art grid (used by the overlay). */
export const MOCHI_EYE = {
  grid: SIZE,
  eyes: [
    { x: EYE.lx + EYE.w / 2, y: EYE.y + EYE.h / 2 },
    { x: EYE.rx + EYE.w / 2, y: EYE.y + EYE.h / 2 },
  ],
  box: EYE.w,
  pupil: 4,
  travel: 2,
} as const;

type Pose = "idle" | "left" | "right";

function drawFrame(pose: Pose, withEyes: boolean): string {
  const ctx = makeCtx();

  // Ears first, so the head disc covers their bases and leaves clean tips.
  ear(ctx, 20);
  ear(ctx, 44);

  // Head + body as one chubby rounded blob.
  roundRectOutlined(ctx, 9, 13, 46, 42, 15, COL.body);
  // A soft belly shade across the lower half (subtle, blends with the body).
  roundRect(ctx, 15, 45, 34, 8, 7, COL.shade);

  // Paws — tucked at the bottom; the active pose lifts one a touch.
  const lpY = pose === "left" ? 53 : 56;
  const rpY = pose === "right" ? 53 : 56;
  paw(ctx, 26, lpY);
  paw(ctx, 38, rpY);

  // Eyes: white boxes (the movable pupils are a DOM overlay).
  roundRectOutlined(ctx, EYE.lx, EYE.y, EYE.w, EYE.h, EYE.r, COL.white);
  roundRectOutlined(ctx, EYE.rx, EYE.y, EYE.w, EYE.h, EYE.r, COL.white);
  if (withEyes) {
    // Static preview: bake a centred pupil so the thumbnail isn't eyeless.
    for (const e of MOCHI_EYE.eyes) {
      const p = MOCHI_EYE.pupil;
      roundRect(ctx, e.x - p / 2, e.y - p / 2, p, p, 1, COL.outline);
    }
  }

  // Peach blush under each eye, tucked inside the face.
  ellipse(ctx, 21, 41, 3, 2, COL.cheek);
  ellipse(ctx, 43, 41, 3, 2, COL.cheek);

  // Tiny nose + little mouth.
  px(ctx, 31, 39, COL.nose);
  px(ctx, 32, 39, COL.nose);
  px(ctx, 30, 41, COL.outline);
  px(ctx, 31, 42, COL.outline);
  px(ctx, 32, 42, COL.outline);
  px(ctx, 33, 41, COL.outline);

  return ctx.canvas.toDataURL("image/png");
}

export interface GeneratedSkins {
  idle: string;
  typing: [string, string];
}

/** Live-widget frames (no baked pupils — the overlay tracks the cursor). */
export function generateMochiSkins(): GeneratedSkins {
  return { idle: drawFrame("idle", false), typing: [drawFrame("left", false), drawFrame("right", false)] };
}

/** Static thumbnail frames (eyes baked in — no live overlay). */
export function generateMochiPreview(): GeneratedSkins {
  return { idle: drawFrame("idle", true), typing: [drawFrame("left", true), drawFrame("right", true)] };
}

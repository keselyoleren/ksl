/**
 * pixelArt.ts
 * -----------
 * Generates the default "bongo cat" skins at runtime instead of shipping
 * binary PNGs. Each frame is drawn pixel-by-pixel onto a small offscreen
 * canvas (hard 1px squares, no anti-aliasing) and exported as a PNG
 * data-URL. The frontend then treats these exactly like any other image
 * `src`, so the custom-skin override path stays identical.
 *
 * Frames:
 *   idle  -> both paws raised above the desk
 *   left  -> left paw down on the desk  (right paw up)
 *   right -> right paw down on the desk (left paw up)
 */

const SIZE = 64;

/** Every colour the cat art needs. Presets override the cat-body parts; the
 *  wooden desk colours stay constant across all of them. */
export interface Palette {
  outline: string;
  body: string;
  pink: string;
  cheek: string;
  eye: string;
  deskTop: string;
  desk: string;
  deskShadow: string;
}

/** Shared desk (keyboard surface) colours, reused by every preset. */
const DESK = {
  deskTop: "#e3c89a",
  desk: "#c8a06e",
  deskShadow: "#a8814f",
} as const;

/** The original white cat. */
const CLASSIC: Palette = {
  outline: "#2b2b2b",
  body: "#fafafa",
  pink: "#ff9ec4",
  cheek: "#ffc0d8",
  eye: "#2b2b2b",
  ...DESK,
};

/**
 * The palette the draw helpers currently render with. `renderFrame` swaps it
 * before each (synchronous) draw, so all the helpers below can stay parameter
 * free and just read `active`.
 */
let active: Palette = CLASSIC;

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

/** Filled axis-aligned rectangle. */
function rect(ctx: Ctx, x: number, y: number, w: number, h: number, color: string): void {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, h);
}

/** Filled disc using the circle equation (crisp, no AA). */
function disc(ctx: Ctx, cx: number, cy: number, r: number, color: string): void {
  for (let y = -r; y <= r; y++) {
    for (let x = -r; x <= r; x++) {
      if (x * x + y * y <= r * r) px(ctx, cx + x, cy + y, color);
    }
  }
}

/** Disc with a 1px outline ring (outline drawn first, then fill on top). */
function discOutlined(ctx: Ctx, cx: number, cy: number, r: number, fill: string): void {
  disc(ctx, cx, cy, r + 1, active.outline);
  disc(ctx, cx, cy, r, fill);
}

/** Upward-pointing triangle (apex up), base centred on cx at baseY. */
function triangle(ctx: Ctx, cx: number, baseY: number, half: number, height: number, color: string): void {
  for (let i = 0; i <= height; i++) {
    const w = Math.round(half * (1 - i / height));
    const y = baseY - i;
    for (let x = cx - w; x <= cx + w; x++) px(ctx, x, y, color);
  }
}

/** A rounded "tube" — the union of discs along a segment (used for arms). */
function tube(ctx: Ctx, x0: number, y0: number, x1: number, y1: number, r: number, color: string): void {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    disc(ctx, Math.round(x0 + (x1 - x0) * t), Math.round(y0 + (y1 - y0) * t), r, color);
  }
}

/** Outlined arm from a shoulder to a paw position, with three little toes. */
function arm(ctx: Ctx, sx: number, sy: number, pawX: number, pawY: number): void {
  // Outline pass (slightly thicker / larger).
  tube(ctx, sx, sy, pawX, pawY, 4, active.outline);
  disc(ctx, pawX, pawY, 6, active.outline);
  // Fill pass.
  tube(ctx, sx, sy, pawX, pawY, 3, active.body);
  disc(ctx, pawX, pawY, 5, active.body);
  // Toe creases.
  px(ctx, pawX - 2, pawY + 2, active.outline);
  px(ctx, pawX, pawY + 3, active.outline);
  px(ctx, pawX + 2, pawY + 2, active.outline);
}

/** Head, ears and face — identical across every frame. */
function drawHeadAndBody(ctx: Ctx): void {
  // Body dome (sits behind the desk).
  discOutlined(ctx, 32, 52, 17, active.body);

  // Ears: dark outline, white fill, pink inner. Drawn before the head so
  // the head disc covers their bases and leaves clean pointy tips.
  for (const cx of [20, 44]) {
    triangle(ctx, cx, 16, 8, 13, active.outline);
    triangle(ctx, cx, 15, 6, 11, active.body);
    triangle(ctx, cx, 14, 3, 7, active.pink);
  }

  // Head.
  discOutlined(ctx, 32, 24, 15, active.body);

  // NOTE: the eyes are intentionally NOT drawn here. They are rendered as a
  // separate DOM overlay (see `FACE` + the `#eyes` layer in the frontend) so
  // the pupils can move to follow the cursor. The cheeks/nose/mouth stay baked.

  // Rosy cheeks.
  disc(ctx, 20, 28, 2, active.cheek);
  disc(ctx, 44, 28, 2, active.cheek);

  // Nose + little "w" mouth.
  disc(ctx, 32, 28, 1, active.pink);
  px(ctx, 30, 31, active.outline);
  px(ctx, 31, 32, active.outline);
  px(ctx, 32, 31, active.outline);
  px(ctx, 33, 32, active.outline);
  px(ctx, 34, 31, active.outline);
}

/**
 * Draw the neutral (forward-looking) eyes. The live widget leaves these out
 * and overlays movable pupils instead, but static previews (e.g. the settings
 * thumbnails) bake them in so the default cat doesn't look eyeless.
 */
function drawEyes(ctx: Ctx): void {
  for (const e of FACE.eyes) {
    disc(ctx, e.x, e.y, FACE.eyeRadius, active.eye);
    px(ctx, e.x + 1, e.y - 1, active.body); // tiny highlight
  }
}

/** The wooden desk the paws rest on. */
function drawDesk(ctx: Ctx): void {
  rect(ctx, 2, 41, 60, 1, active.outline);
  rect(ctx, 2, 42, 60, 2, active.deskTop);
  rect(ctx, 2, 44, 60, 6, active.desk);
  rect(ctx, 2, 50, 60, 2, active.deskShadow);
  rect(ctx, 2, 52, 60, 1, active.outline);
}

type Pose = "idle" | "left" | "right";

const SHOULDER_L: [number, number] = [19, 38];
const SHOULDER_R: [number, number] = [45, 38];
const PAW = {
  leftUp: [13, 33] as [number, number],
  leftDown: [19, 40] as [number, number],
  rightUp: [51, 33] as [number, number],
  rightDown: [45, 40] as [number, number],
};

function renderFrame(pose: Pose, withEyes = false, palette: Palette = CLASSIC): string {
  active = palette; // helpers below read the active palette
  const ctx = makeCtx();

  drawHeadAndBody(ctx);
  if (withEyes) drawEyes(ctx);
  drawDesk(ctx);

  // Arms are drawn last, over the desk. Left first so a raised right paw
  // overlaps cleanly.
  const leftPaw = pose === "left" ? PAW.leftDown : PAW.leftUp;
  const rightPaw = pose === "right" ? PAW.rightDown : PAW.rightUp;
  arm(ctx, SHOULDER_L[0], SHOULDER_L[1], leftPaw[0], leftPaw[1]);
  arm(ctx, SHOULDER_R[0], SHOULDER_R[1], rightPaw[0], rightPaw[1]);

  return ctx.canvas.toDataURL("image/png");
}

/**
 * Eye layout for the default cat, in the 64×64 art grid. The frontend uses
 * this to place the movable pupil overlay exactly where the baked eyes used
 * to be, so the cursor-tracking eyes line up with the rest of the face.
 */
export const FACE = {
  size: SIZE,
  eyeRadius: 2,
  eyes: [
    { x: 25, y: 23 },
    { x: 39, y: 23 },
  ],
} as const;

export interface GeneratedSkins {
  idle: string;
  /** Two alternating typing frames (left paw down, right paw down). */
  typing: [string, string];
}

// ------------------------------------------------------------------ //
// Presets — ready-made cat styles the user can pick from in Settings
// ------------------------------------------------------------------ //

export interface Preset {
  id: string;
  /** Human label shown under the swatch. */
  name: string;
  palette: Palette;
}

/** Helper: a preset is the classic cat with a few colours overridden. */
function preset(id: string, name: string, over: Partial<Palette>): Preset {
  return { id, name, palette: { ...CLASSIC, ...over } };
}

/** The built-in cat styles. The first one ("classic") is the default. */
export const PRESETS: Preset[] = [
  preset("classic", "Putih Klasik", {}),
  preset("orange", "Oranye", { body: "#f6a04b", cheek: "#ffb27a", eye: "#3a2a17" }),
  preset("black", "Hitam", {
    outline: "#15151c",
    body: "#3a3a48",
    cheek: "#5a5a70",
    eye: "#9be29b",
  }),
  preset("gray", "Abu-abu", { body: "#b9c0cc", cheek: "#cfd6e0", eye: "#2b2b2b" }),
  preset("cream", "Krem Siam", { body: "#f0e0c0", cheek: "#e8c9a0", eye: "#5aa6d6" }),
  preset("pink", "Pink Kawaii", { body: "#ffc8de", cheek: "#ff9ec4", eye: "#7a3a5a" }),
  preset("mint", "Mint", { body: "#bde6cf", cheek: "#9fd9bb", eye: "#2b5d45" }),
];

/** Look up a preset by id, falling back to the classic cat. */
export function presetById(id: string | null | undefined): Preset {
  return PRESETS.find((p) => p.id === id) ?? PRESETS[0];
}

/**
 * Build skins for a given palette. The live widget passes `withEyes = false`
 * (a pupil overlay tracks the cursor); static thumbnails pass `true`.
 */
export function generateSkins(palette: Palette, withEyes = false): GeneratedSkins {
  return {
    idle: renderFrame("idle", withEyes, palette),
    typing: [renderFrame("left", withEyes, palette), renderFrame("right", withEyes, palette)],
  };
}

/**
 * Default (classic) skins for the live widget. Eyes are omitted — the widget
 * overlays movable pupils that follow the cursor.
 */
export function generateDefaultSkins(): GeneratedSkins {
  return generateSkins(CLASSIC, false);
}

/**
 * Like {@link generateDefaultSkins} but with neutral eyes baked in — for
 * static contexts (e.g. settings-page thumbnails) that have no pupil overlay.
 */
export function generateDefaultPreview(): GeneratedSkins {
  return generateSkins(CLASSIC, true);
}

import type { AppTheme } from "./themes";

/** The ANSI hues a Host's monogram can take. */
export const ansiHues = ["red", "green", "yellow", "blue", "magenta", "cyan"] as const;
export type AnsiHue = (typeof ansiHues)[number];

/** How much of the hue a monogram tile tints over whatever lies under it (`bg-ansi-*\/15`). */
export const tileAlpha = 0.15;
/** The text contrast a monogram aims for; WCAG AA is 4.5, the rest is margin for rounding. */
const inkContrast = 4.6;

type Rgb = readonly [number, number, number];

/** Precomputed sRGB byte (0..255) -> linear luminance channel lookup table (zero `Math.pow` at runtime). */
const SRGB_LUT = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const s = i / 255;
  SRGB_LUT[i] = s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

const parse = (hex: string): Rgb => {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

const formatRgb = (r: number, g: number, b: number): string =>
  `#${((1 << 24) | (Math.round(r) << 16) | (Math.round(g) << 8) | Math.round(b)).toString(16).slice(1)}`;

const luminanceRgb = (r: number, g: number, b: number): number =>
  0.2126 * SRGB_LUT[r]! + 0.7152 * SRGB_LUT[g]! + 0.0722 * SRGB_LUT[b]!;

const contrastLum = (l1: number, l2: number): number =>
  l1 >= l2 ? (l1 + 0.05) / (l2 + 0.05) : (l2 + 0.05) / (l1 + 0.05);

export function contrast(a: string, b: string): number {
  const [ar, ag, ab] = parse(a);
  const [br, bg, bb] = parse(b);
  return contrastLum(luminanceRgb(ar, ag, ab), luminanceRgb(br, bg, bb));
}

/**
 * The tile's backings are the ground (Home and tabs), sidebar, active tab surface, raised
 * popover (picker and palette), and the hover and selection fills from `src/index.css`.
 */
export function tileBackings(theme: AppTheme): string[] {
  const { ground, sidebar, surface, raised, foreground, primary } = theme.ui;
  const over = (top: string, alpha: number, under: string) => {
    const [tr, tg, tb] = parse(top);
    const [ur, ug, ub] = parse(under);
    const inv = 1 - alpha;
    return formatRgb(tr * alpha + ur * inv, tg * alpha + ug * inv, tb * alpha + ub * inv);
  };
  return [
    ground,
    sidebar,
    surface,
    raised,
    over(foreground, 0.09, ground),
    over(foreground, 0.09, raised),
    over(primary, 0.14, sidebar),
  ];
}

/** The tile fill (the hue at `tileAlpha`) over `backing`. */
export function tileFill(theme: AppTheme, hue: AnsiHue, backing: string): string {
  const [hr, hg, hb] = parse(theme.terminal[hue]);
  const [br, bg, bb] = parse(backing);
  const inv = 1 - tileAlpha;
  return formatRgb(hr * tileAlpha + br * inv, hg * tileAlpha + bg * inv, hb * tileAlpha + bb * inv);
}

/** Per-theme WeakMap cache so repeated theme previews/switches resolve in O(1). */
const inkCache = new WeakMap<AppTheme, Partial<Record<AnsiHue, string>>>();

/**
 * The colour of a monogram's letters. The bare ANSI hue is too faint against its own tint in many
 * themes, so the letters take as much of the hue as still reads at AA on every tile and the rest
 * from the theme's text colour. Where even that is too dull (Solarized's), the text colour is first
 * pushed towards black on a light theme, white on a dark one, only as far as it takes.
 */
export function monogramInk(theme: AppTheme, hue: AnsiHue): string {
  let cached = inkCache.get(theme);
  if (cached?.[hue]) return cached[hue]!;

  const [hr, hg, hb] = parse(theme.terminal[hue]);
  const [tr, tg, tb] = parse(theme.ui.foreground);
  const end = theme.appearance === "dark" ? 255 : 0;

  // Contrast over all tile fills is bounded by the darkest and brightest fill luminance.
  const { ground, sidebar, surface, raised, primary } = theme.ui;
  const [gr, gg, gb] = parse(ground);
  const [sr, sg, sb] = parse(sidebar);
  const [ur, ug, ub] = parse(surface);
  const [rr, rg, rb] = parse(raised);
  const [pr, pg, pb] = parse(primary);
  const backings: readonly Rgb[] = [
    [gr, gg, gb],
    [sr, sg, sb],
    [ur, ug, ub],
    [rr, rg, rb],
    [Math.round(tr * 0.09 + gr * 0.91), Math.round(tg * 0.09 + gg * 0.91), Math.round(tb * 0.09 + gb * 0.91)],
    [Math.round(tr * 0.09 + rr * 0.91), Math.round(tg * 0.09 + rg * 0.91), Math.round(tb * 0.09 + rb * 0.91)],
    [Math.round(pr * 0.14 + sr * 0.86), Math.round(pg * 0.14 + sg * 0.86), Math.round(pb * 0.14 + sb * 0.86)],
  ];

  const invTile = 1 - tileAlpha;
  let minFillLum = Infinity;
  let maxFillLum = -Infinity;
  for (let i = 0; i < backings.length; i++) {
    const [br, bg, bb] = backings[i]!;
    const lum = luminanceRgb(
      Math.round(hr * tileAlpha + br * invTile),
      Math.round(hg * tileAlpha + bg * invTile),
      Math.round(hb * tileAlpha + bb * invTile),
    );
    if (lum < minFillLum) minFillLum = lum;
    if (lum > maxFillLum) maxFillLum = lum;
  }

  const meetsContrast = (r: number, g: number, b: number): boolean => {
    const lum = luminanceRgb(r, g, b);
    return contrastLum(lum, minFillLum) >= inkContrast && contrastLum(lum, maxFillLum) >= inkContrast;
  };

  let result = formatRgb(end, end, end);
  for (let pushStep = 0; pushStep <= 10; pushStep++) {
    const push = pushStep * 0.1;
    const poleR = end * push + tr * (1 - push);
    const poleG = end * push + tg * (1 - push);
    const poleB = end * push + tb * (1 - push);

    // Check minimum hue share (step 6 = 0.30) first: if it fails, no larger share can pass.
    const minR = Math.round(hr * 0.3 + poleR * 0.7);
    const minG = Math.round(hg * 0.3 + poleG * 0.7);
    const minB = Math.round(hb * 0.3 + poleB * 0.7);
    if (!meetsContrast(minR, minG, minB)) continue;

    // Binary search largest hue share in [6..20] (step * 0.05 = 0.30..1.00) that satisfies contrast.
    let lo = 6;
    let hi = 20;
    let bestStep = 6;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const share = mid * 0.05;
      const inv = 1 - share;
      if (meetsContrast(Math.round(hr * share + poleR * inv), Math.round(hg * share + poleG * inv), Math.round(hb * share + poleB * inv))) {
        bestStep = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const share = bestStep * 0.05;
    const inv = 1 - share;
    result = formatRgb(hr * share + poleR * inv, hg * share + poleG * inv, hb * share + poleB * inv);
    break;
  }

  if (!cached) {
    cached = Object.create(null) as Partial<Record<AnsiHue, string>>;
    inkCache.set(theme, cached);
  }
  cached[hue] = result;
  return result;
}

export interface RGBA { r: number; g: number; b: number; a?: number }

export const round = (n: number, d = 2) => {
  if (!isFinite(n)) return 0;
  const f = 10 ** d;
  const v = Math.round(n * f) / f;
  return Object.is(v, -0) ? 0 : v;
};
export const px = (n: number) => (round(n) === 0 ? "0" : `${round(n)}px`);

const hex2 = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, "0");

/** Exact hex (#rrggbb or #rrggbbaa). */
export function toHex(c: RGBA, opacity = 1): string {
  const a = (c.a ?? 1) * opacity;
  const base = `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}`.toUpperCase();
  return a >= 0.999 ? base : base + hex2(a).toUpperCase();
}

/** CSS color: hex when opaque, rgba() otherwise. */
export function toCssColor(c: RGBA, opacity = 1): string {
  const a = round((c.a ?? 1) * opacity, 3);
  if (a >= 0.999) return toHex(c);
  const ch = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255);
  return `rgba(${ch(c.r)}, ${ch(c.g)}, ${ch(c.b)}, ${a})`;
}

export type Matrix = [[number, number, number], [number, number, number]];
export const IDENTITY: Matrix = [[1, 0, 0], [0, 1, 0]];

export function multiply(a: Matrix, b: Matrix): Matrix {
  return [
    [a[0][0] * b[0][0] + a[0][1] * b[1][0], a[0][0] * b[0][1] + a[0][1] * b[1][1], a[0][0] * b[0][2] + a[0][1] * b[1][2] + a[0][2]],
    [a[1][0] * b[0][0] + a[1][1] * b[1][0], a[1][0] * b[0][1] + a[1][1] * b[1][1], a[1][0] * b[0][2] + a[1][1] * b[1][2] + a[1][2]],
  ];
}
export function invert(m: Matrix): Matrix {
  const [[a, c, e], [b, d, f]] = m;
  const det = a * d - b * c || 1e-12;
  return [[d / det, -c / det, (c * f - d * e) / det], [-b / det, a / det, (b * e - a * f) / det]];
}
export function apply(m: Matrix, x: number, y: number) { return { x: m[0][0] * x + m[0][1] * y + m[0][2], y: m[1][0] * x + m[1][1] * y + m[1][2] }; }

/** Rotation in CSS degrees (clockwise) from a Figma transform. */
export function rotationDeg(m?: Matrix): number {
  if (!m) return 0;
  return round((Math.atan2(m[1][0], m[0][0]) * 180) / Math.PI, 2);
}
export function isFlipped(m?: Matrix) { return !!m && m[0][0] * m[1][1] - m[0][1] * m[1][0] < 0; }

export const BLEND: Record<string, string | null> = {
  PASS_THROUGH: null, NORMAL: null, DARKEN: "darken", MULTIPLY: "multiply", LINEAR_BURN: "plus-darker", COLOR_BURN: "color-burn",
  LIGHTEN: "lighten", SCREEN: "screen", LINEAR_DODGE: "plus-lighter", COLOR_DODGE: "color-dodge", OVERLAY: "overlay",
  SOFT_LIGHT: "soft-light", HARD_LIGHT: "hard-light", DIFFERENCE: "difference", EXCLUSION: "exclusion", HUE: "hue",
  SATURATION: "saturation", COLOR: "color", LUMINOSITY: "luminosity",
};

/** Figma easing presets -> CSS timing function. Values match Figma's prototype presets. */
export const EASING: Record<string, string> = {
  LINEAR: "linear",
  EASE_IN: "cubic-bezier(0.42, 0, 1, 1)",
  EASE_OUT: "cubic-bezier(0, 0, 0.58, 1)",
  EASE_IN_AND_OUT: "cubic-bezier(0.42, 0, 0.58, 1)",
  EASE_IN_BACK: "cubic-bezier(0.3, -0.05, 0.7, -0.5)",
  EASE_OUT_BACK: "cubic-bezier(0.45, 1.45, 0.8, 1)",
  EASE_IN_AND_OUT_BACK: "cubic-bezier(0.7, -0.4, 0.4, 1.4)",
};
/** Figma spring presets (mass, stiffness, damping). */
export const SPRINGS: Record<string, { mass: number; stiffness: number; damping: number }> = {
  GENTLE: { mass: 1, stiffness: 100, damping: 15 },
  QUICK: { mass: 1, stiffness: 300, damping: 20 },
  BOUNCY: { mass: 1, stiffness: 600, damping: 15 },
  SLOW: { mass: 1, stiffness: 80, damping: 20 },
};

/** Simulate a damped spring and return CSS `linear()` easing + settle duration (ms). */
export function springToCss(s: { mass: number; stiffness: number; damping: number }) {
  const { mass: m, stiffness: k, damping: c } = s;
  const w0 = Math.sqrt(k / m), zeta = c / (2 * Math.sqrt(k * m));
  const pos = (t: number) => {
    if (zeta < 1) { const wd = w0 * Math.sqrt(1 - zeta * zeta); return 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + ((zeta * w0) / wd) * Math.sin(wd * t)); }
    if (zeta === 1) return 1 - Math.exp(-w0 * t) * (1 + w0 * t);
    const r1 = -w0 * (zeta - Math.sqrt(zeta * zeta - 1)), r2 = -w0 * (zeta + Math.sqrt(zeta * zeta - 1));
    return 1 - (r2 * Math.exp(r1 * t) - r1 * Math.exp(r2 * t)) / (r2 - r1);
  };
  let settle = 0;
  for (let t = 0; t < 10; t += 0.001) { if (Math.abs(pos(t) - 1) > 0.001) settle = t; }
  settle = Math.max(settle, 0.05);
  const N = 40;
  const pts = Array.from({ length: N + 1 }, (_, i) => round(pos((settle * i) / N), 4));
  pts[N] = 1;
  return { easing: `linear(${pts.join(", ")})`, durationMs: Math.round(settle * 1000) };
}

export function easingToCss(e: any): { css: string; durationOverrideMs?: number; note?: string } {
  if (!e?.type) return { css: "ease" };
  if (EASING[e.type]) return { css: EASING[e.type] };
  if (e.type === "CUSTOM_CUBIC_BEZIER" && e.easingFunctionCubicBezier) {
    const b = e.easingFunctionCubicBezier;
    return { css: `cubic-bezier(${round(b.x1, 3)}, ${round(b.y1, 3)}, ${round(b.x2, 3)}, ${round(b.y2, 3)})` };
  }
  const spring = e.type === "CUSTOM_SPRING" ? e.easingFunctionSpring : SPRINGS[e.type];
  if (spring) {
    const r = springToCss(spring);
    return { css: r.easing, durationOverrideMs: r.durationMs, note: `spring ${e.type} (mass ${spring.mass}, stiffness ${spring.stiffness}, damping ${spring.damping}) sampled to CSS linear(); duration is the physical settle time` };
  }
  return { css: "ease", note: `unknown easing ${e.type}` };
}

export function slug(s: string) {
  return (s || "node").toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").slice(0, 40) || "node";
}

export const isVisible = (n: any) => n && n.visible !== false;
export const visiblePaints = (p?: any[]) => (p ?? []).filter((x) => x && x.visible !== false);

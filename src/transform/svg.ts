import type { LoadedFile } from "../client/file-store.js";
import { IDENTITY, Matrix, invert, multiply, round, toHex, visiblePaints, BLEND, isVisible } from "./util.js";

export interface SvgOptions {
  imageUrl?: (ref: string) => string | undefined;
  imageSize?: (ref: string) => { w: number; h: number } | undefined;
  /** Add data-figma-id / data-name attributes. */
  includeIds?: boolean;
  /** "render" (default): viewBox covers shadows / outside strokes. "node": viewBox = the node box, overflow visible (for embedding in layout). */
  bounds?: "render" | "node";
}

/**
 * Absolute transform of a node. In the REST API `relativeTransform` is relative to the node's
 * *parent* (GROUP and BOOLEAN_OPERATION included), so absolute = product of the chain.
 */
export function absoluteTransform(file: LoadedFile, id: string): Matrix {
  const chain: any[] = [];
  let cur: string | null = id;
  while (cur) {
    const e = file.entry(cur);
    if (!e || e.node.type === "CANVAS" || e.node.type === "DOCUMENT") break;
    chain.unshift(e.node);
    cur = e.parentId;
  }
  let m: Matrix = IDENTITY;
  for (const n of chain) {
    const rt: Matrix | undefined = n.relativeTransform;
    if (rt) m = multiply(m, rt);
    else if (n.absoluteBoundingBox) m = [[1, 0, n.absoluteBoundingBox.x], [0, 1, n.absoluteBoundingBox.y]];
  }
  return m;
}

const fmt = (m: Matrix) => `matrix(${[m[0][0], m[1][0], m[0][1], m[1][1], m[0][2], m[1][2]].map((v) => round(v, 4)).join(" ")})`;
const isIdentity = (m: Matrix) => Math.abs(m[0][0] - 1) < 1e-6 && Math.abs(m[1][1] - 1) < 1e-6 && Math.abs(m[0][1]) < 1e-6 && Math.abs(m[1][0]) < 1e-6 && Math.abs(m[0][2]) < 1e-4 && Math.abs(m[1][2]) < 1e-4;
const escAttr = (s: string) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

class Ctx {
  defs: string[] = [];
  notes = new Set<string>();
  private n = 0;
  uid(p: string) { return `${p}${++this.n}`; }
  constructor(public file: LoadedFile, public opts: SvgOptions) {}
}

function paintAttr(ctx: Ctx, p: any, w: number, h: number): { fill: string; opacity?: number; blend?: string } | null {
  const op = p.opacity ?? 1;
  const blend = BLEND[p.blendMode] ?? undefined;
  const stops = () => (p.gradientStops ?? []).map((s: any) => `<stop offset="${round(s.position, 4)}" stop-color="${toHex({ ...s.color, a: 1 })}"${(s.color.a ?? 1) < 1 ? ` stop-opacity="${round(s.color.a, 4)}"` : ""}/>`).join("");
  switch (p.type) {
    case "SOLID": return { fill: toHex({ ...p.color, a: 1 }), opacity: (p.color.a ?? 1) * op, blend };
    case "GRADIENT_LINEAR": {
      const [a, b] = p.gradientHandlePositions; const id = ctx.uid("lg");
      ctx.defs.push(`<linearGradient id="${id}" x1="${round(a.x * w, 3)}" y1="${round(a.y * h, 3)}" x2="${round(b.x * w, 3)}" y2="${round(b.y * h, 3)}" gradientUnits="userSpaceOnUse">${stops()}</linearGradient>`);
      return { fill: `url(#${id})`, opacity: op, blend };
    }
    case "GRADIENT_RADIAL": case "GRADIENT_DIAMOND": case "GRADIENT_ANGULAR": {
      const [a, b, c] = p.gradientHandlePositions; const id = ctx.uid("rg");
      const m: Matrix = [[(b.x - a.x) * w, (c.x - a.x) * w, a.x * w], [(b.y - a.y) * h, (c.y - a.y) * h, a.y * h]];
      if (p.type !== "GRADIENT_RADIAL") ctx.notes.add(`${p.type} has no SVG primitive; approximated as radial (use figma_export_images format=svg for Figma's own rasterised version)`);
      ctx.defs.push(`<radialGradient id="${id}" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="${fmt(m)}">${stops()}</radialGradient>`);
      return { fill: `url(#${id})`, opacity: op, blend };
    }
    case "IMAGE": {
      const url = p.imageRef ? ctx.opts.imageUrl?.(p.imageRef) : undefined;
      const dim = p.imageRef ? ctx.opts.imageSize?.(p.imageRef) : undefined;
      const id = ctx.uid("img");
      const href = escAttr(url ?? `figma-image:${p.imageRef}`);
      const R = (v: number) => round(v, 3);
      if (p.scaleMode === "TILE") {
        const sf = p.scalingFactor ?? 1;
        const tw = dim ? dim.w * sf : w, th = dim ? dim.h * sf : h;
        if (!dim) ctx.notes.add("tiled image fill: native size unknown until figma_get_image_fills has downloaded it");
        ctx.defs.push(`<pattern id="${id}" patternUnits="userSpaceOnUse" width="${R(tw)}" height="${R(th)}"><image href="${href}" width="${R(tw)}" height="${R(th)}" preserveAspectRatio="none"/></pattern>`);
      } else if (p.scaleMode === "STRETCH" && p.imageTransform) {
        // crop: imageTransform maps node unit square -> image unit square; invert it and scale to node px
        const inv = invert(p.imageTransform as Matrix);
        const m: Matrix = [[inv[0][0] * w, inv[0][1] * w, inv[0][2] * w], [inv[1][0] * h, inv[1][1] * h, inv[1][2] * h]];
        ctx.defs.push(`<pattern id="${id}" patternUnits="userSpaceOnUse" width="${R(w)}" height="${R(h)}"><image href="${href}" width="1" height="1" preserveAspectRatio="none" transform="${fmt(m)}"/></pattern>`);
      } else {
        const par = p.scaleMode === "FIT" ? "xMidYMid meet" : p.scaleMode === "STRETCH" ? "none" : "xMidYMid slice";
        ctx.defs.push(`<pattern id="${id}" patternUnits="userSpaceOnUse" width="${R(w)}" height="${R(h)}"><image href="${href}" width="${R(w)}" height="${R(h)}" preserveAspectRatio="${par}"/></pattern>`);
      }
      if (!url) ctx.notes.add("image fills reference figma-image:<imageRef>; download them with figma_get_image_fills and substitute");
      return { fill: `url(#${id})`, opacity: op, blend };
    }
    default: return null;
  }
}

function effectsFilter(ctx: Ctx, n: any): string | null {
  const fx = (n.effects ?? []).filter((e: any) => e.visible !== false);
  if (!fx.length) return null;
  const id = ctx.uid("fx");
  const parts: string[] = [];
  let last = "SourceGraphic";
  const drops: string[] = [];
  fx.forEach((e: any, i: number) => {
    const c = e.color ?? { r: 0, g: 0, b: 0, a: 0.25 };
    const sd = round((e.radius ?? 0) / 2, 3);
    if (e.type === "DROP_SHADOW") {
      const r = `ds${i}`;
      const spread = e.spread ? `<feMorphology radius="${Math.abs(e.spread)}" operator="${e.spread > 0 ? "dilate" : "erode"}" in="SourceAlpha" result="${r}m"/>` : "";
      parts.push(`${spread}<feOffset in="${e.spread ? r + "m" : "SourceAlpha"}" dx="${e.offset?.x ?? 0}" dy="${e.offset?.y ?? 0}"/><feGaussianBlur stdDeviation="${sd}"/><feColorMatrix type="matrix" values="0 0 0 0 ${round(c.r, 4)} 0 0 0 0 ${round(c.g, 4)} 0 0 0 0 ${round(c.b, 4)} 0 0 0 ${round(c.a ?? 1, 4)} 0" result="${r}"/>`);
      drops.push(r);
    } else if (e.type === "INNER_SHADOW") {
      const r = `is${i}`;
      parts.push(`<feOffset in="SourceAlpha" dx="${e.offset?.x ?? 0}" dy="${e.offset?.y ?? 0}"/><feGaussianBlur stdDeviation="${sd}" result="${r}b"/><feComposite in="SourceAlpha" in2="${r}b" operator="arithmetic" k2="1" k3="-1" result="${r}c"/><feColorMatrix in="${r}c" type="matrix" values="0 0 0 0 ${round(c.r, 4)} 0 0 0 0 ${round(c.g, 4)} 0 0 0 0 ${round(c.b, 4)} 0 0 0 ${round(c.a ?? 1, 4)} 0" result="${r}col"/><feComposite in="${r}col" in2="${last}" operator="over" result="${r}"/>`);
      // inner shadow drawn over the shape itself
      last = r;
    } else if (e.type === "LAYER_BLUR") {
      parts.push(`<feGaussianBlur in="${last}" stdDeviation="${sd}" result="lb${i}"/>`); last = `lb${i}`;
    } else if (e.type === "BACKGROUND_BLUR") {
      ctx.notes.add("background blur cannot be expressed in standalone SVG (use CSS backdrop-filter)");
    } else ctx.notes.add(`effect ${e.type} not rendered in SVG`);
  });
  const merge = `<feMerge>${drops.map((d) => `<feMergeNode in="${d}"/>`).join("")}<feMergeNode in="${last}"/></feMerge>`;
  ctx.defs.push(`<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%" color-interpolation-filters="sRGB">${parts.join("")}${merge}</filter>`);
  return id;
}

function geometryPaths(ctx: Ctx, n: any, geos: any[] | undefined, paints: any[] | undefined, w: number, h: number, extra = ""): string {
  if (!geos?.length) return "";
  const vis = visiblePaints(paints);
  if (!vis.length) return "";
  let out = "";
  for (const g of geos) {
    for (const p of vis) {
      const a = paintAttr(ctx, p, w, h);
      if (!a) continue;
      const rule = g.windingRule === "EVENODD" ? ` fill-rule="evenodd" clip-rule="evenodd"` : "";
      const op = a.opacity !== undefined && a.opacity < 0.9999 ? ` fill-opacity="${round(a.opacity, 4)}"` : "";
      const bl = a.blend ? ` style="mix-blend-mode:${a.blend}"` : "";
      out += `<path d="${g.path}"${rule} fill="${a.fill}"${op}${bl}${extra}/>`;
    }
  }
  return out;
}

function rectPath(n: any, w: number, h: number) {
  const r: number[] = n.rectangleCornerRadii ?? [n.cornerRadius ?? 0, n.cornerRadius ?? 0, n.cornerRadius ?? 0, n.cornerRadius ?? 0];
  const [tl, tr, br, bl] = r.map((v) => Math.min(v, w / 2, h / 2));
  if (!tl && !tr && !br && !bl) return `M0 0H${w}V${h}H0Z`;
  return `M${tl} 0H${w - tr}A${tr} ${tr} 0 0 1 ${w} ${tr}V${h - br}A${br} ${br} 0 0 1 ${w - br} ${h}H${bl}A${bl} ${bl} 0 0 1 0 ${h - bl}V${tl}A${tl} ${tl} 0 0 1 ${tl} 0Z`;
}

function renderNode(ctx: Ctx, n: any, toRoot: Matrix, depth: number): string {
  if (!isVisible(n)) return "";
  const m = toRoot;
  const w = n.size?.x ?? n.absoluteBoundingBox?.width ?? 0, h = n.size?.y ?? n.absoluteBoundingBox?.height ?? 0;
  const attrs: string[] = [];
  if (!isIdentity(m)) attrs.push(`transform="${fmt(m)}"`);
  if ((n.opacity ?? 1) < 1) attrs.push(`opacity="${round(n.opacity, 4)}"`);
  const bm = BLEND[n.blendMode]; if (bm) attrs.push(`style="mix-blend-mode:${bm}"`);
  const fid = effectsFilter(ctx, n); if (fid) attrs.push(`filter="url(#${fid})"`);
  if (ctx.opts.includeIds) attrs.push(`data-figma-id="${escAttr(n.id)}" data-name="${escAttr(n.name)}"`);
  let inner = "";

  if (n.type === "TEXT") {
    inner += renderText(ctx, n);
  } else {
    // own geometry (frames/rects/vectors/booleans all carry fillGeometry with geometry=paths)
    let fg = n.fillGeometry;
    if ((!fg || !fg.length) && visiblePaints(n.fills).length && !["GROUP", "BOOLEAN_OPERATION"].includes(n.type)) fg = [{ path: rectPath(n, w, h), windingRule: "NONZERO" }];
    inner += geometryPaths(ctx, n, fg, n.fills, w, h);
    if (n.type !== "BOOLEAN_OPERATION") inner += renderChildren(ctx, n, depth);
    // strokes on top of children for frames, as Figma does.
    // For closed shapes the REST strokeGeometry of INSIDE/OUTSIDE strokes is a ring centred on the edge
    // (2x the weight); Figma clips it to the fill shape (INSIDE) or cuts the fill shape out (OUTSIDE).
    let strokeSvg = geometryPaths(ctx, n, n.strokeGeometry, n.strokes, w, h);
    const align = n.strokeAlign ?? "INSIDE";
    const shape = (n.fillGeometry?.length ? n.fillGeometry : (!["VECTOR", "LINE", "BOOLEAN_OPERATION", "GROUP"].includes(n.type) ? [{ path: rectPath(n, w, h), windingRule: "NONZERO" }] : null)) as any[] | null;
    // Verified against Figma renders: INSIDE needs the clip (2px chip ring). OUTSIDE is drawn as-is: masking
    // out the fill made thin outside strokes measurably lighter than Figma's own render.
    if (strokeSvg && shape && align === "INSIDE" && n.type !== "LINE") {
      const shapePaths = shape.map((g: any) => `<path d="${g.path}"${g.windingRule === "EVENODD" ? ` fill-rule="evenodd" clip-rule="evenodd"` : ""}/>`).join("");
      if (align === "INSIDE") {
        // a soft <mask> (not a hard clipPath) keeps the antialiased edge like Figma's renderer
        const cid = ctx.uid("sclip");
        ctx.defs.push(`<mask id="${cid}" maskUnits="userSpaceOnUse" x="-100000" y="-100000" width="200000" height="200000"><g fill="white">${shapePaths}</g></mask>`);
        strokeSvg = `<g mask="url(#${cid})">${strokeSvg}</g>`;
      } else {
        const mid = ctx.uid("smask");
        ctx.defs.push(`<mask id="${mid}" maskUnits="userSpaceOnUse" x="-100000" y="-100000" width="200000" height="200000"><rect x="-100000" y="-100000" width="200000" height="200000" fill="white"/><g fill="black">${shapePaths}</g></mask>`);
        strokeSvg = `<g mask="url(#${mid})">${strokeSvg}</g>`;
      }
    }
    inner += strokeSvg;
    if (!n.strokeGeometry?.length && visiblePaints(n.strokes).length && (n.strokeWeight ?? 0) > 0) ctx.notes.add(`node "${n.name}" has strokes but no strokeGeometry; stroke omitted`);
  }
  if (!inner) return "";
  return `<g ${attrs.join(" ")}>${inner}</g>`.replace("<g >", "<g>");
}

function renderChildren(ctx: Ctx, n: any, depth: number): string {
  const kids: any[] = n.children ?? [];
  if (!kids.length) return "";
  const w = n.size?.x ?? 0, h = n.size?.y ?? 0;
  let out = "";
  let maskStack = "";
  let openMasks = 0;
  for (const c of kids) {
    const rel: Matrix = c.relativeTransform ?? IDENTITY;
    if (c.isMask) {
      // a hidden mask layer does not mask anything in Figma
      if (c.visible === false) continue;
      const mid = ctx.uid("mask");
      const content = renderNode(ctx, { ...c, isMask: false, effects: [], opacity: 1 }, rel, depth + 1);
      const type = c.maskType === "LUMINANCE" ? "luminance" : "alpha";
      ctx.defs.push(`<mask id="${mid}" style="mask-type:${type}" maskUnits="userSpaceOnUse" x="-100000" y="-100000" width="200000" height="200000">${content}</mask>`);
      maskStack += `<g mask="url(#${mid})">`;
      openMasks++;
      continue;
    }
    out += maskStack; maskStack = "";
    out += renderNode(ctx, c, rel, depth + 1);
  }
  out += "</g>".repeat(openMasks);
  if (n.clipsContent && ["FRAME", "COMPONENT", "INSTANCE", "COMPONENT_SET"].includes(n.type)) {
    const cid = ctx.uid("clip");
    ctx.defs.push(`<clipPath id="${cid}"><path d="${rectPath(n, w, h)}"/></clipPath>`);
    out = `<g clip-path="url(#${cid})">${out}</g>`;
  }
  return out;
}

function renderText(ctx: Ctx, n: any): string {
  ctx.notes.add("text is emitted as <text> elements (REST geometry has no glyph outlines); for pixel-exact text use figma_export_images with format=svg (svg_outline_text)");
  const s = n.style ?? {};
  const f = visiblePaints(n.fills)[0];
  const fill = f?.type === "SOLID" ? toHex({ ...f.color, a: 1 }) : "#000";
  const op = f?.type === "SOLID" ? (f.color.a ?? 1) * (f.opacity ?? 1) : 1;
  const fs = s.fontSize ?? 14;
  const lh = s.lineHeightPx ?? fs * 1.2;
  const w = n.size?.x ?? 0, h = n.size?.y ?? 0;
  const anchor = s.textAlignHorizontal === "CENTER" ? "middle" : s.textAlignHorizontal === "RIGHT" ? "end" : "start";
  const x = anchor === "middle" ? w / 2 : anchor === "end" ? w : 0;
  const lines = String(n.characters ?? "").split("\n");
  // vertical alignment of the text block inside its box, then CSS-style half-leading per line.
  // Ascent/descent default to Inter's metrics (0.969 / 0.242 em), close for most UI sans fonts.
  const asc = 0.96875, desc = 0.2421875;
  const blockH = lines.length * lh;
  const top0 = s.textAlignVertical === "CENTER" ? (h - blockH) / 2 : s.textAlignVertical === "BOTTOM" ? h - blockH : 0;
  const baseline = (i: number) => top0 + i * lh + (lh - (asc + desc) * fs) / 2 + asc * fs;
  const tc = (t: string) => (s.textCase === "UPPER" ? t.toUpperCase() : s.textCase === "LOWER" ? t.toLowerCase() : t);
  const tspans = lines.map((l, i) => `<tspan x="${round(x, 2)}" y="${round(baseline(i), 2)}">${tc(l).replace(/&/g, "&amp;").replace(/</g, "&lt;")}</tspan>`).join("");
  return `<text font-family="${escAttr(s.fontFamily ?? "sans-serif")}" font-size="${s.fontSize ?? 14}" font-weight="${s.fontWeight ?? 400}"${s.italic ? ` font-style="italic"` : ""}${s.letterSpacing ? ` letter-spacing="${round(s.letterSpacing, 3)}"` : ""} text-anchor="${anchor}" fill="${fill}"${op < 1 ? ` fill-opacity="${round(op, 4)}"` : ""} xml:space="preserve">${tspans}</text>`;
}

/** Render a node subtree to a standalone SVG string (in the node's own coordinate space). */
export function nodeToSvg(file: LoadedFile, nodeId: string, opts: SvgOptions = {}): { svg: string; notes: string[]; width: number; height: number } {
  const n = file.node(nodeId);
  const ctx = new Ctx(file, opts);
  const w = n.size?.x ?? n.absoluteBoundingBox?.width ?? 0, h = n.size?.y ?? n.absoluteBoundingBox?.height ?? 0;
  // view box: render bounds (includes shadows / outside strokes) mapped into the node's local space when unrotated
  let vb = { x: 0, y: 0, w, h };
  const rb = n.absoluteRenderBounds, bb = n.absoluteBoundingBox;
  const abs = absoluteTransform(file, n.id);
  const unrotated = Math.abs(abs[0][1]) < 1e-6 && Math.abs(abs[1][0]) < 1e-6;
  if (rb && bb && unrotated && opts.bounds !== "node") vb = { x: rb.x - bb.x, y: rb.y - bb.y, w: rb.width, h: rb.height };
  if (!unrotated) ctx.notes.add("root node is rotated; SVG is rendered in its unrotated local frame");
  // root drawn with identity (its own space); keep opacity/effects
  const body = renderNode(ctx, { ...n }, IDENTITY, 0);
  const R = (v: number) => round(v, 3);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${R(vb.w)}" height="${R(vb.h)}" viewBox="${R(vb.x)} ${R(vb.y)} ${R(vb.w)} ${R(vb.h)}"${opts.bounds === "node" ? ` overflow="visible" style="overflow:visible"` : ""} fill="none">` +
    (ctx.defs.length ? `<defs>${ctx.defs.join("")}</defs>` : "") + body + `</svg>`;
  return { svg, notes: [...ctx.notes], width: R(vb.w), height: R(vb.h) };
}

/** Transform from node `id` local space into ancestor `rootId` local space. */
export function localToAncestor(file: LoadedFile, id: string, rootId: string): Matrix {
  return multiply(invert(absoluteTransform(file, rootId)), absoluteTransform(file, id));
}

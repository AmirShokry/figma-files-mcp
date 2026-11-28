import { BLEND, isVisible, px, rotationDeg, isFlipped, round, toCssColor, visiblePaints, Matrix } from "./util.js";

export type CssDecls = Record<string, string>;
export interface CssResult { css: CssDecls; notes: string[] }
export interface CssContext {
  /** imageRef -> URL/path, used for IMAGE fills. */
  imageUrl?: (imageRef: string) => string | undefined;
  /** Native pixel size of a downloaded image (needed for TILE fills). */
  imageSize?: (imageRef: string) => { w: number; h: number } | undefined;
  /** Emit left/top etc. for absolutely-positioned nodes (default true). */
  positioning?: boolean;
}

const VECTOR_TYPES = new Set(["VECTOR", "BOOLEAN_OPERATION", "STAR", "LINE", "ELLIPSE", "REGULAR_POLYGON"]);
export const isVectorLike = (n: any) => VECTOR_TYPES.has(n?.type);
const isAutoLayout = (n: any) => n && (n.layoutMode === "HORIZONTAL" || n.layoutMode === "VERTICAL");

function boxSize(n: any) {
  if (n.size) return { w: n.size.x, h: n.size.y };
  const b = n.absoluteBoundingBox;
  return { w: b?.width ?? 0, h: b?.height ?? 0 };
}

// ---------- paints ----------

/** Single paint -> CSS <image> or color layer. */
export function paintToCss(p: any, w: number, h: number, ctx: CssContext, notes: string[]): string | null {
  const op = p.opacity ?? 1;
  switch (p.type) {
    case "SOLID":
      return toCssColor(p.color, op);
    case "GRADIENT_LINEAR": {
      const [p0, p1] = p.gradientHandlePositions ?? [];
      if (!p0 || !p1) return null;
      const x0 = p0.x * w, y0 = p0.y * h, x1 = p1.x * w, y1 = p1.y * h;
      const dx = x1 - x0, dy = y1 - y0;
      const angleRad = Math.atan2(dx, -dy); // CSS: 0deg = to top, clockwise
      const sin = Math.sin(angleRad), cos = Math.cos(angleRad);
      const L = Math.abs(w * sin) + Math.abs(h * cos) || 1;
      // CSS gradient line passes through the box centre; project Figma's handles onto it.
      const cx = w / 2, cy = h / 2;
      const proj = (x: number, y: number) => ((x - cx) * sin - (y - cy) * cos) / L + 0.5;
      const t0 = proj(x0, y0), t1 = proj(x1, y1);
      const stops = (p.gradientStops ?? []).map((s: any) => `${toCssColor(s.color, op)} ${round((t0 + s.position * (t1 - t0)) * 100, 2)}%`);
      return `linear-gradient(${round((angleRad * 180) / Math.PI, 2)}deg, ${stops.join(", ")})`;
    }
    case "GRADIENT_RADIAL":
    case "GRADIENT_DIAMOND": {
      const [p0, p1, p2] = p.gradientHandlePositions ?? [];
      if (!p0 || !p1 || !p2) return null;
      const rx = Math.hypot((p1.x - p0.x) * w, (p1.y - p0.y) * h);
      const ry = Math.hypot((p2.x - p0.x) * w, (p2.y - p0.y) * h);
      const rot = Math.atan2((p1.y - p0.y) * h, (p1.x - p0.x) * w);
      if (Math.abs(rot) > 0.01 && Math.abs(Math.abs(rot) - Math.PI) > 0.01) notes.push(`radial gradient is rotated ${round((rot * 180) / Math.PI)}deg; CSS radial-gradient cannot rotate, ellipse axes approximated (use the SVG export for exact rendering)`);
      if (p.type === "GRADIENT_DIAMOND") notes.push("diamond gradient has no CSS equivalent; approximated with an elliptical radial-gradient (use SVG/PNG export for exact rendering)");
      const stops = (p.gradientStops ?? []).map((s: any) => `${toCssColor(s.color, op)} ${round(s.position * 100, 2)}%`);
      return `radial-gradient(${round(rx)}px ${round(ry)}px at ${round(p0.x * 100, 2)}% ${round(p0.y * 100, 2)}%, ${stops.join(", ")})`;
    }
    case "GRADIENT_ANGULAR": {
      const [p0, p1] = p.gradientHandlePositions ?? [];
      if (!p0 || !p1) return null;
      const from = (Math.atan2((p1.x - p0.x) * w, -(p1.y - p0.y) * h) * 180) / Math.PI;
      const stops = (p.gradientStops ?? []).map((s: any) => `${toCssColor(s.color, op)} ${round(s.position * 360, 2)}deg`);
      return `conic-gradient(from ${round(from, 2)}deg at ${round(p0.x * 100, 2)}% ${round(p0.y * 100, 2)}%, ${stops.join(", ")})`;
    }
    case "IMAGE": {
      const url = p.imageRef ? ctx.imageUrl?.(p.imageRef) : undefined;
      const ref = url ? `url("${url}")` : `url("figma-image:${p.imageRef}")`;
      if (!url) notes.push(`image fill imageRef=${p.imageRef}: call figma_get_image_fills to download it, then replace the url()`);
      if (p.filters && Object.values(p.filters).some((v) => v)) notes.push(`image has Figma image filters ${JSON.stringify(p.filters)} (exposure/contrast/saturation/temperature/tint/highlights/shadows); approximate with CSS filter or bake into the asset`);
      if (op < 1) notes.push(`image fill opacity ${round(op, 3)}: CSS background layers have no per-layer opacity; use a pseudo-element with opacity`);
      if (p.rotation) notes.push(`image fill rotated ${p.rotation}deg`);
      return ref;
    }
    case "VIDEO":
      notes.push(`video fill (videoRef=${p.videoRef}); render with <video>`);
      return null;
    default:
      notes.push(`paint type ${p.type} not representable in CSS`);
      return null;
  }
}

function imageLayerProps(p: any, w: number, h: number, ctx: CssContext, notes: string[]) {
  switch (p.scaleMode) {
    case "FIT": return { size: "contain", repeat: "no-repeat", position: "center" };
    case "TILE": {
      const dim = p.imageRef ? ctx.imageSize?.(p.imageRef) : undefined;
      const sf = p.scalingFactor ?? 1;
      if (!dim) notes.push(`tiled image (scale ${sf}): tile = native image size x ${sf}; run figma_get_image_fills so the exact px size can be computed`);
      return { size: dim ? `${round(dim.w * sf, 3)}px ${round(dim.h * sf, 3)}px` : "auto", repeat: "repeat", position: "0 0" };
    }
    case "STRETCH": {
      // "Crop" mode: imageTransform maps the node's unit square into the image's unit square
      const t = p.imageTransform;
      if (t && Math.abs(t[0][1]) < 1e-6 && Math.abs(t[1][0]) < 1e-6 && t[0][0] > 0 && t[1][1] > 0) {
        const sw = w / t[0][0], sh = h / t[1][1];
        return { size: `${round(sw, 3)}px ${round(sh, 3)}px`, repeat: "no-repeat", position: `${round(-t[0][2] * sw, 3)}px ${round(-t[1][2] * sh, 3)}px` };
      }
      if (t) notes.push(`cropped image with rotation/skew imageTransform ${JSON.stringify(t)}; approximated as stretch (use figma_get_svg for exact)`);
      return { size: "100% 100%", repeat: "no-repeat", position: "0 0" };
    }
    default: return { size: "cover", repeat: "no-repeat", position: "center" }; // FILL
  }
}

/** Figma fills (bottom->top) -> CSS background (top->bottom). */
export function fillsToBackground(fills: any[], w: number, h: number, ctx: CssContext, notes: string[]): CssDecls {
  const vis = visiblePaints(fills);
  if (!vis.length) return {};
  if (vis.length === 1 && vis[0].type === "SOLID") {
    const out: CssDecls = { background: toCssColor(vis[0].color, vis[0].opacity ?? 1) };
    const bm = BLEND[vis[0].blendMode]; if (bm) out["background-blend-mode"] = bm;
    return out;
  }
  const layers: string[] = [], sizes: string[] = [], repeats: string[] = [], positions: string[] = [], blends: string[] = [];
  let anyImage = false, anyBlend = false;
  const top = [...vis].reverse();
  top.forEach((p, i) => {
    let css = paintToCss(p, w, h, ctx, notes);
    if (!css) return;
    const isLast = i === top.length - 1;
    if (p.type === "SOLID" && !isLast) css = `linear-gradient(0deg, ${css} 0%, ${css} 100%)`;
    layers.push(css);
    if (p.type === "IMAGE") { anyImage = true; const ip = imageLayerProps(p, w, h, ctx, notes); sizes.push(ip.size); repeats.push(ip.repeat); positions.push(ip.position); }
    else { sizes.push("auto"); repeats.push("no-repeat"); positions.push("0 0"); }
    const bm = BLEND[p.blendMode] ?? "normal"; if (bm !== "normal") anyBlend = true; blends.push(bm);
  });
  if (!layers.length) return {};
  const out: CssDecls = { background: layers.join(", ") };
  if (anyImage) { out["background-size"] = sizes.join(", "); out["background-repeat"] = repeats.join(", "); out["background-position"] = positions.join(", "); }
  if (anyBlend) out["background-blend-mode"] = blends.join(", ");
  return out;
}

// ---------- strokes ----------

function strokesToCss(n: any, w: number, h: number, ctx: CssContext, notes: string[]): CssDecls {
  const strokes = visiblePaints(n.strokes);
  if (!strokes.length) return {};
  const out: CssDecls = {};
  const weight = n.strokeWeight ?? 1;
  const isw = n.individualStrokeWeights;
  if (strokes.length > 1) notes.push(`${strokes.length} stacked strokes; CSS shows only the top one (${strokes.map((s) => s.type).join(", ")})`);
  const top = strokes[strokes.length - 1];
  const dashed = Array.isArray(n.strokeDashes) && n.strokeDashes.length > 0;
  const style = dashed ? (n.strokeDashes[0] <= weight * 1.01 ? "dotted" : "dashed") : "solid";
  if (dashed) notes.push(`stroke dash pattern [${n.strokeDashes.join(", ")}] (CSS border-style only approximates; use SVG for exact dashes)`);
  const color = top.type === "SOLID" ? toCssColor(top.color, top.opacity ?? 1) : null;
  const gradient = top.type !== "SOLID" ? paintToCss(top, w, h, ctx, notes) : null;
  const align = n.strokeAlign ?? "INSIDE";

  // Figma INSIDE strokes are painted over the box and take NO layout space (unless "include stroke in layout"
  // is on). CSS borders do take space, so they shift children and grow hug-sized boxes. Use layout-neutral
  // equivalents: outline with negative offset (follows border-radius), or inset shadows for per-side weights.
  const layoutStroke = !!n.strokesIncludedInLayout;
  if (align === "INSIDE" || isw) {
    if (gradient || layoutStroke) {
      if (isw) {
        for (const side of ["top", "right", "bottom", "left"] as const) {
          const v = isw[side] ?? 0;
          if (v > 0) out[`border-${side}`] = `${px(v)} ${style} ${color ?? "transparent"}`;
        }
      } else out.border = `${px(weight)} ${style} ${color ?? "transparent"}`;
      if (gradient) { out["border-image"] = `${gradient} 1`; notes.push("gradient stroke via border-image (border-radius is ignored by border-image in CSS)"); }
      out["box-sizing"] = "border-box";
      if (gradient && !layoutStroke) notes.push("gradient inside stroke emitted as a border, which takes layout space (Figma's doesn't): children shift by the stroke width");
    } else if (isw) {
      const c = color ?? "currentColor";
      const sh: string[] = [];
      if (isw.top) sh.push(`inset 0 ${px(isw.top)} 0 0 ${c}`);
      if (isw.right) sh.push(`inset ${px(-isw.right)} 0 0 0 ${c}`);
      if (isw.bottom) sh.push(`inset 0 ${px(-isw.bottom)} 0 0 ${c}`);
      if (isw.left) sh.push(`inset ${px(isw.left)} 0 0 0 ${c}`);
      out["--stroke-shadows"] = sh.join(", ");
      if (dashed) notes.push("dashed per-side strokes can't be inset shadows; drawn solid");
      if (align !== "INSIDE") notes.push(`per-side stroke weights with strokeAlign ${align}; emitted as inside strokes`);
    } else {
      // outline paints ABOVE children, like Figma strokes (an inset shadow would paint below them)
      out.outline = `${px(weight)} ${style} ${color ?? "transparent"}`;
      out["outline-offset"] = px(-weight);
    }
  } else {
    out.outline = `${px(weight)} ${style} ${color ?? "transparent"}`;
    out["outline-offset"] = align === "CENTER" ? px(-weight / 2) : "0";
    if (gradient) notes.push(`gradient ${align.toLowerCase()} stroke can't be an outline; use SVG export or a wrapper with background ${gradient}`);
  }
  return out;
}

// ---------- effects ----------

function effectsToCss(n: any, notes: string[], target: "box" | "text" | "vector"): CssDecls {
  const effects = (n.effects ?? []).filter((e: any) => e.visible !== false);
  if (!effects.length) return {};
  const shadows: string[] = [], filters: string[] = [], backdrop: string[] = [];
  for (const e of effects) {
    const col = e.color ? toCssColor(e.color) : "rgba(0, 0, 0, 0.25)";
    const ox = px(e.offset?.x ?? 0), oy = px(e.offset?.y ?? 0), r = px(e.radius ?? 0), sp = e.spread ? ` ${px(e.spread)}` : "";
    switch (e.type) {
      case "DROP_SHADOW":
        if (target === "box") shadows.push(`${ox} ${oy} ${r}${sp} ${col}`);
        else if (target === "text") shadows.push(`${ox} ${oy} ${r} ${col}`);
        else filters.push(`drop-shadow(${ox} ${oy} ${r} ${col})`);
        if (e.spread && target !== "box") notes.push("shadow spread not supported for text/vector shadows in CSS");
        if (e.showShadowBehindNode) notes.push("drop shadow has 'show behind transparent areas' enabled");
        break;
      case "INNER_SHADOW":
        if (target === "box") shadows.push(`inset ${ox} ${oy} ${r}${sp} ${col}`);
        else notes.push("inner shadow on text/vector has no CSS equivalent; use SVG export");
        break;
      case "LAYER_BLUR":
        filters.push(`blur(${px((e.radius ?? 0) / 2)})`);
        if (e.blurType === "PROGRESSIVE") notes.push(`progressive layer blur (start ${e.startRadius ?? "?"} -> end ${e.radius}); CSS approximation uses uniform blur, use mask-image + layered blur for fidelity`);
        break;
      case "BACKGROUND_BLUR":
        backdrop.push(`blur(${px((e.radius ?? 0) / 2)})`);
        if (e.blurType === "PROGRESSIVE") notes.push("progressive background blur approximated as uniform backdrop blur");
        break;
      default:
        notes.push(`effect ${e.type} (e.g. noise/texture/glass) has no CSS equivalent: ${JSON.stringify(e)}`);
    }
  }
  const out: CssDecls = {};
  if (shadows.length) out[target === "text" ? "text-shadow" : "box-shadow"] = shadows.join(", ");
  if (filters.length) out.filter = filters.join(" ");
  if (backdrop.length) { out["backdrop-filter"] = backdrop.join(" "); out["-webkit-backdrop-filter"] = backdrop.join(" "); }
  return out;
}

// ---------- layout ----------

const JUSTIFY: Record<string, string> = { MIN: "flex-start", CENTER: "center", MAX: "flex-end", SPACE_BETWEEN: "space-between" };
const ALIGN: Record<string, string> = { MIN: "flex-start", CENTER: "center", MAX: "flex-end", BASELINE: "baseline" };

function containerLayout(n: any, notes: string[]): CssDecls {
  const out: CssDecls = {};
  if (isAutoLayout(n)) {
    out.display = "flex";
    out["flex-direction"] = n.layoutMode === "HORIZONTAL" ? "row" : "column";
    const jc = JUSTIFY[n.primaryAxisAlignItems ?? "MIN"]; if (jc !== "flex-start") out["justify-content"] = jc;
    const ai = ALIGN[n.counterAxisAlignItems ?? "MIN"]; out["align-items"] = ai;
    if (n.layoutWrap === "WRAP") {
      out["flex-wrap"] = "wrap";
      if (n.counterAxisAlignContent === "SPACE_BETWEEN") out["align-content"] = "space-between";
      else out["align-content"] = ai === "baseline" ? "flex-start" : ai;
    }
    const gap = n.itemSpacing ?? 0, cgap = n.counterAxisSpacing;
    if (n.primaryAxisAlignItems !== "SPACE_BETWEEN" && gap) {
      if (n.layoutWrap === "WRAP" && cgap !== undefined && cgap !== gap)
        out.gap = n.layoutMode === "HORIZONTAL" ? `${px(cgap)} ${px(gap)}` : `${px(gap)} ${px(cgap)}`;
      else out.gap = px(gap);
    } else if (n.layoutWrap === "WRAP" && cgap) out[n.layoutMode === "HORIZONTAL" ? "row-gap" : "column-gap"] = px(cgap);
    if (gap < 0) notes.push(`negative item spacing ${gap}px (CSS gap can't be negative; use negative margins on children)`);
    if (n.itemReverseZIndex) notes.push("'canvas stacking: first on top' enabled (earlier children paint above later ones; set z-index descending)");
  } else if (n.layoutMode === "GRID") {
    out.display = "grid";
    const tracks = (sizing: any[] | undefined, count: number | undefined) =>
      sizing?.length ? sizing.map((t: any) => (t.type === "FIXED" ? px(t.value) : t.type === "HUG" ? "auto" : `${t.value ?? 1}fr`)).join(" ") : count ? `repeat(${count}, 1fr)` : undefined;
    const cols = tracks(n.gridColumnsSizing, n.gridColumnCount), rows = tracks(n.gridRowsSizing, n.gridRowCount);
    if (cols) out["grid-template-columns"] = cols;
    if (rows) out["grid-template-rows"] = rows;
    if (n.gridRowGap || n.gridColumnGap) out.gap = `${px(n.gridRowGap ?? 0)} ${px(n.gridColumnGap ?? 0)}`;
  }
  const pads = [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft].map((v) => v ?? 0);
  if (pads.some((v) => v)) {
    out.padding = pads[0] === pads[2] && pads[1] === pads[3] ? (pads[0] === pads[1] ? px(pads[0]) : `${px(pads[0])} ${px(pads[1])}`) : pads.map(px).join(" ");
    // Figma sizes include padding
    out["box-sizing"] = "border-box";
  }
  return out;
}

/** How this node sits inside its parent: flex-child sizing or absolute position w/ constraints. */
function selfLayout(n: any, parent: any | null, ctx: CssContext, notes: string[]): CssDecls {
  const out: CssDecls = {};
  const { w, h } = boxSize(n);
  const rot = rotationDeg(n.relativeTransform);
  const inFlow = parent && (isAutoLayout(parent) || parent.layoutMode === "GRID") && n.layoutPositioning !== "ABSOLUTE";
  const parentIsPage = !parent || parent.type === "CANVAS" || parent.type === "SECTION";

  const sizeH = n.layoutSizingHorizontal ?? (n.type === "TEXT" && (n.style?.textAutoResize === "WIDTH_AND_HEIGHT") ? "HUG" : "FIXED");
  const sizeV = n.layoutSizingVertical ?? (n.type === "TEXT" && n.style?.textAutoResize && n.style.textAutoResize !== "NONE" ? "HUG" : "FIXED");

  if (inFlow && parent.layoutMode !== "GRID") {
    const horiz = parent.layoutMode === "HORIZONTAL";
    const primary = horiz ? sizeH : sizeV, counter = horiz ? sizeV : sizeH;
    // primary axis
    if (primary === "FILL" || n.layoutGrow === 1) { out.flex = "1 0 0"; }
    else if (primary === "FIXED") out[horiz ? "width" : "height"] = px(horiz ? w : h);
    // counter axis
    if (counter === "FILL" || n.layoutAlign === "STRETCH") out["align-self"] = "stretch";
    else if (counter === "FIXED") out[horiz ? "height" : "width"] = px(horiz ? h : w);
    if (n.layoutAlign && ALIGN[n.layoutAlign] && n.layoutAlign !== "INHERIT" && n.layoutAlign !== "STRETCH") out["align-self"] = ALIGN[n.layoutAlign];
    if (primary === "HUG" || counter === "HUG") out["flex-shrink"] = "0";
    else if (!out.flex) out["flex-shrink"] = "0";
  } else if (inFlow && parent.layoutMode === "GRID") {
    if (n.gridColumnAnchorIndex !== undefined) out["grid-column"] = `${n.gridColumnAnchorIndex + 1} / span ${n.gridColumnSpan ?? 1}`;
    if (n.gridRowAnchorIndex !== undefined) out["grid-row"] = `${n.gridRowAnchorIndex + 1} / span ${n.gridRowSpan ?? 1}`;
    if (sizeH === "FIXED") out.width = px(w); else if (sizeH === "FILL") out["justify-self"] = "stretch";
    if (sizeV === "FIXED") out.height = px(h); else if (sizeV === "FILL") out["align-self"] = "stretch";
    if (n.gridChildHorizontalAlign && n.gridChildHorizontalAlign !== "AUTO") out["justify-self"] = ALIGN[n.gridChildHorizontalAlign] ?? "auto";
    if (n.gridChildVerticalAlign && n.gridChildVerticalAlign !== "AUTO") out["align-self"] = ALIGN[n.gridChildVerticalAlign] ?? "auto";
  } else if (parentIsPage) {
    // hug-contents: shrink-wrap like Figma (a block-level flex container would otherwise stretch)
    out.width = sizeH === "HUG" ? "fit-content" : px(w);
    if (sizeV !== "HUG") out.height = px(h);
  } else {
    // absolute inside a plain frame/group (or ABSOLUTE child of auto layout)
    const pb = parent.absoluteBoundingBox, nb = n.absoluteBoundingBox;
    // center of the axis-aligned bbox == center of the rotated box, so this is exact under rotation
    const cx = nb ? nb.x + nb.width / 2 - pb.x : w / 2, cy = nb ? nb.y + nb.height / 2 - pb.y : h / 2;
    const left = cx - w / 2, top = cy - h / 2;
    const pw = pb?.width ?? 0, ph = pb?.height ?? 0;
    out.position = "absolute";
    if (ctx.positioning !== false) {
      const c = n.constraints ?? { horizontal: "LEFT", vertical: "TOP" };
      const groupLike = parent.type === "GROUP" || parent.type === "BOOLEAN_OPERATION";
      const hz = groupLike ? "LEFT" : c.horizontal, vt = groupLike ? "TOP" : c.vertical;
      switch (hz) {
        case "RIGHT": out.right = px(pw - left - w); out.width = px(w); break;
        case "LEFT_RIGHT": out.left = px(left); out.right = px(pw - left - w); break;
        case "CENTER": out.left = `calc(50% + ${round(left + w / 2 - pw / 2)}px)`; out.width = px(w); out.translate = "-50% 0"; break;
        case "SCALE": out.left = `${round((left / (pw || 1)) * 100, 3)}%`; out.width = `${round((w / (pw || 1)) * 100, 3)}%`; break;
        default: out.left = px(left); out.width = px(w);
      }
      switch (vt) {
        case "BOTTOM": out.bottom = px(ph - top - h); out.height = px(h); break;
        case "TOP_BOTTOM": out.top = px(top); out.bottom = px(ph - top - h); break;
        case "CENTER": out.top = `calc(50% + ${round(top + h / 2 - ph / 2)}px)`; out.height = px(h); out.translate = out.translate ? "-50% -50%" : "0 -50%"; break;
        case "SCALE": out.top = `${round((top / (ph || 1)) * 100, 3)}%`; out.height = `${round((h / (ph || 1)) * 100, 3)}%`; break;
        default: out.top = px(top); out.height = px(h);
      }
      if (n.type === "TEXT" && n.style?.textAutoResize === "WIDTH_AND_HEIGHT") { delete out.width; delete out.height; }
      if (n.type === "TEXT" && n.style?.textAutoResize === "HEIGHT") delete out.height;
    }
  }
  if (n.minWidth != null) out["min-width"] = px(n.minWidth);
  if (n.maxWidth != null) out["max-width"] = px(n.maxWidth);
  if (n.minHeight != null) out["min-height"] = px(n.minHeight);
  if (n.maxHeight != null) out["max-height"] = px(n.maxHeight);
  const m = n.relativeTransform;
  if (m && isFlipped(m)) {
    // exact linear part about the centre (left/top above are centre-based, so this is pixel-exact)
    out.transform = `matrix(${[m[0][0], m[1][0], m[0][1], m[1][1]].map((v: number) => round(v, 4)).join(", ")}, 0, 0)`;
    notes.push("node is mirrored (negative transform determinant); transform is the exact matrix");
  } else if (rot) out.transform = `rotate(${rot}deg)`;
  return out;
}

// ---------- typography ----------

const TEXT_CASE: Record<string, CssDecls> = {
  UPPER: { "text-transform": "uppercase" }, LOWER: { "text-transform": "lowercase" }, TITLE: { "text-transform": "capitalize" },
  SMALL_CAPS: { "font-variant-caps": "small-caps" }, SMALL_CAPS_FORCED: { "font-variant-caps": "all-small-caps" },
};

export function typeStyleToCss(s: any, notes: string[] = []): CssDecls {
  if (!s) return {};
  const out: CssDecls = {};
  if (s.fontFamily) out["font-family"] = /\s/.test(s.fontFamily) ? `"${s.fontFamily}"` : s.fontFamily;
  if (s.fontSize != null) out["font-size"] = px(s.fontSize);
  if (s.fontWeight != null) out["font-weight"] = String(s.fontWeight);
  if (s.italic || /italic|oblique/i.test(s.fontStyle ?? "")) out["font-style"] = "italic";
  if (s.lineHeightUnit === "INTRINSIC_%") out["line-height"] = "normal";
  else if (s.lineHeightUnit === "FONT_SIZE_%" && s.lineHeightPercentFontSize != null) out["line-height"] = String(round(s.lineHeightPercentFontSize / 100, 4));
  else if (s.lineHeightPx != null) out["line-height"] = px(s.lineHeightPx);
  if (s.letterSpacing) out["letter-spacing"] = px(s.letterSpacing);
  const ta: Record<string, string> = { LEFT: "left", RIGHT: "right", CENTER: "center", JUSTIFIED: "justify" };
  if (s.textAlignHorizontal && s.textAlignHorizontal !== "LEFT") out["text-align"] = ta[s.textAlignHorizontal];
  if (s.textCase && TEXT_CASE[s.textCase]) Object.assign(out, TEXT_CASE[s.textCase]);
  if (s.textDecoration === "UNDERLINE") out["text-decoration-line"] = "underline";
  if (s.textDecoration === "STRIKETHROUGH") out["text-decoration-line"] = "line-through";
  if (s.textDecoration && s.textDecoration !== "NONE") {
    if (s.textDecorationStyle && s.textDecorationStyle !== "SOLID") out["text-decoration-style"] = s.textDecorationStyle.toLowerCase();
    if (s.textDecorationThickness?.value != null && s.textDecorationThickness.unit === "PIXELS") out["text-decoration-thickness"] = px(s.textDecorationThickness.value);
    if (s.textDecorationOffset?.value != null && s.textDecorationOffset.unit === "PIXELS") out["text-underline-offset"] = px(s.textDecorationOffset.value);
    if (s.textDecorationSkipInk === false) out["text-decoration-skip-ink"] = "none";
  }
  if (s.opentypeFlags && Object.keys(s.opentypeFlags).length)
    out["font-feature-settings"] = Object.entries(s.opentypeFlags).map(([k, v]) => `"${k.toLowerCase()}" ${v}`).join(", ");
  if (s.fontVariations?.length) out["font-variation-settings"] = s.fontVariations.map((v: any) => `"${v.axisTag ?? v.axisName}" ${v.value}`).join(", ");
  if (s.paragraphSpacing) notes.push(`paragraph spacing ${s.paragraphSpacing}px (apply as margin-bottom between <p> elements)`);
  if (s.paragraphIndent) out["text-indent"] = px(s.paragraphIndent);
  if (s.hyperlink) notes.push(`text is a hyperlink: ${s.hyperlink.type === "URL" ? s.hyperlink.url : "node " + s.hyperlink.nodeID}`);
  if (s.leadingTrim === "CAP_HEIGHT") out["text-box"] = "trim-both cap alphabetic";
  return out;
}

function textSpecific(n: any, notes: string[]): CssDecls {
  const s = n.style ?? {};
  const out: CssDecls = { margin: "0", ...typeStyleToCss(s, notes) };
  const fills = visiblePaints(n.fills);
  if (fills.length === 1 && fills[0].type === "SOLID") out.color = toCssColor(fills[0].color, fills[0].opacity ?? 1);
  else if (fills.length) {
    const { w, h } = boxSize(n);
    const bg = fillsToBackground(fills, w, h, {}, notes);
    Object.assign(out, bg, { "-webkit-background-clip": "text", "background-clip": "text", "-webkit-text-fill-color": "transparent", color: "transparent" });
  }
  if (s.textAutoResize === "WIDTH_AND_HEIGHT") out["white-space"] = "nowrap";
  else if (s.textAutoResize !== undefined || n.layoutSizingHorizontal) out["white-space"] = "pre-wrap";
  if (s.textTruncation === "ENDING") {
    if (s.maxLines && s.maxLines > 1) Object.assign(out, { display: "-webkit-box", "-webkit-line-clamp": String(s.maxLines), "-webkit-box-orient": "vertical", overflow: "hidden" });
    else Object.assign(out, { overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" });
  }
  if (s.textAlignVertical && s.textAlignVertical !== "TOP" && (s.textAutoResize === "NONE" || s.textAutoResize === "TRUNCATE" || n.layoutSizingVertical === "FILL" || n.layoutSizingVertical === "FIXED")) {
    out.display = "flex"; out["flex-direction"] = "column";
    out["justify-content"] = s.textAlignVertical === "CENTER" ? "center" : "flex-end";
  }
  if (n.characterStyleOverrides?.some((x: number) => x !== 0)) notes.push("text has mixed styles: see figma_get_text for per-run styles (spans)");
  if (n.lineTypes?.some((t: string) => t !== "NONE")) notes.push(`text contains lists (${[...new Set(n.lineTypes)].join(", ")}): render as <ul>/<ol>`);
  return out;
}

// ---------- main ----------

/**
 * CSS for one node in the context of its parent. Mirrors the semantics of Figma Dev Mode's CSS panel,
 * plus layout/positioning so the result can be composed into a page.
 */
export function nodeToCss(n: any, parent: any | null, ctx: CssContext = {}): CssResult {
  const notes: string[] = [];
  const css: CssDecls = {};
  const { w, h } = boxSize(n);
  if (!isVisible(n)) notes.push("node is hidden (visible: false) in the design; render with display: none or omit");

  Object.assign(css, selfLayout(n, parent, ctx, notes));

  const hasChildren = (n.children ?? []).length > 0;
  if (n.type === "TEXT") {
    Object.assign(css, textSpecific(n, notes));
    Object.assign(css, effectsToCss(n, notes, "text"));
  } else if (isVectorLike(n)) {
    notes.push("vector shape: render with figma_get_svg; fill/stroke below apply to the inline <svg> paths (e.g. for themed icons)");
    const vf = visiblePaints(n.fills), vs = visiblePaints(n.strokes);
    if (vf.length === 1 && vf[0].type === "SOLID") css.fill = toCssColor(vf[0].color, vf[0].opacity ?? 1);
    else if (vf.length) css.fill = `/* ${vf.map((p) => p.type.toLowerCase()).join(" + ")} paint: see SVG */ currentColor`;
    if (vs.length === 1 && vs[0].type === "SOLID") { css.stroke = toCssColor(vs[0].color, vs[0].opacity ?? 1); if (n.strokeWeight) css["stroke-width"] = px(n.strokeWeight); }
    Object.assign(css, effectsToCss(n, notes, "vector"));
  } else {
    Object.assign(css, containerLayout(n, notes));
    if (hasChildren && !isAutoLayout(n) && n.layoutMode !== "GRID") css.position = css.position ?? "relative";
    else if (hasChildren && (n.children ?? []).some((c: any) => c.layoutPositioning === "ABSOLUTE")) css.position = css.position ?? "relative";
    Object.assign(css, fillsToBackground(n.fills ?? [], w, h, ctx, notes));
    Object.assign(css, strokesToCss(n, w, h, ctx, notes));
    if (n.type === "ELLIPSE") css["border-radius"] = "50%";
    else if (n.rectangleCornerRadii && n.rectangleCornerRadii.some((r: number) => r)) {
      const r = n.rectangleCornerRadii as number[];
      css["border-radius"] = r.every((v) => v === r[0]) ? px(r[0]) : r.map(px).join(" ");
    } else if (n.cornerRadius) css["border-radius"] = px(n.cornerRadius);
    if (n.cornerSmoothing) notes.push(`corner smoothing ${round(n.cornerSmoothing * 100)}% (iOS-style squircle); CSS border-radius is circular. Use SVG mask or 'corner-shape: superellipse()' where supported`);
    Object.assign(css, effectsToCss(n, notes, "box"));
    if (css["--stroke-shadows"]) {
      // stroke drawn on top of any effect shadows (first in the list paints on top)
      css["box-shadow"] = [css["--stroke-shadows"], css["box-shadow"]].filter(Boolean).join(", ");
      delete css["--stroke-shadows"];
    }
    if (n.clipsContent) css.overflow = "hidden";
    if (n.overflowDirection && n.overflowDirection !== "NONE") {
      const o = n.overflowDirection;
      if (o === "HORIZONTAL_SCROLLING") css["overflow-x"] = "auto";
      else if (o === "VERTICAL_SCROLLING") css["overflow-y"] = "auto";
      else if (o === "HORIZONTAL_AND_VERTICAL_SCROLLING") css.overflow = "auto";
      delete (o !== "HORIZONTAL_AND_VERTICAL_SCROLLING" ? css : {}).overflow;
      if (n.clipsContent && o !== "HORIZONTAL_AND_VERTICAL_SCROLLING") css[o === "HORIZONTAL_SCROLLING" ? "overflow-y" : "overflow-x"] = "hidden";
    }
  }
  if (n.scrollBehavior === "FIXED") { notes.push("prototype: layer is FIXED when the parent scrolls (position: sticky/fixed)"); }
  if (n.scrollBehavior === "STICKY_SCROLLS") { css.position = "sticky"; notes.push("prototype: sticky while scrolling (set top/left offset)"); }

  const op = n.opacity ?? 1;
  if (op < 1) css.opacity = String(round(op, 3));
  const bm = BLEND[n.blendMode];
  if (bm) css["mix-blend-mode"] = bm;
  if (n.blendMode === "LINEAR_BURN" || n.blendMode === "LINEAR_DODGE") notes.push(`blend mode ${n.blendMode} mapped to ${bm} (limited browser support)`);
  if (n.isMask && n.visible !== false) notes.push(`this layer is a ${n.maskType ?? "ALPHA"} mask for the siblings above it (CSS: mask-image / clip-path on the masked siblings, or use SVG)`);
  if (n.boundVariables && Object.keys(n.boundVariables).length) notes.push(`bound variables: ${Object.keys(n.boundVariables).join(", ")} (see figma_get_design_tokens)`);
  return { css, notes: [...new Set(notes)] };
}

export function cssToString(selector: string, css: CssDecls, indent = ""): string {
  const body = Object.entries(css).map(([k, v]) => `${indent}  ${k}: ${v};`).join("\n");
  return `${indent}${selector} {\n${body}\n${indent}}`;
}

export type { Matrix };

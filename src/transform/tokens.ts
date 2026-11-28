import type { LoadedFile } from "../client/file-store.js";
import { fillsToBackground, typeStyleToCss, CssDecls } from "./css.js";
import { round, slug, toCssColor, toHex, visiblePaints } from "./util.js";


export interface ResolvedStyle {
  id: string; key: string; name: string; styleType: string; description?: string; remote: boolean;
  /** Raw Figma values taken from the first node that uses the style. */
  value: any;
  css: CssDecls;
  usageCount: number;
  exampleNodeId?: string;
}

/**
 * Resolve every style referenced in the file to its actual values.
 * The REST file JSON lists styles as id->{name,styleType}; values are taken from nodes applying them
 * (exactly what Figma renders), so remote library styles resolve too.
 */
export function resolveStyles(file: LoadedFile): ResolvedStyle[] {
  const meta: Record<string, any> = file.json.styles ?? {};
  const found = new Map<string, ResolvedStyle>();
  for (const [, e] of file.index) {
    const n = e.node;
    if (!n.styles) continue;
    for (const [slot, sid] of Object.entries<string>(n.styles)) {
      const m = meta[sid];
      const st = m?.styleType ?? (slot === "text" ? "TEXT" : slot === "effect" ? "EFFECT" : slot === "grid" ? "GRID" : "FILL");
      let r = found.get(sid);
      if (!r) {
        r = { id: sid, key: m?.key, name: m?.name ?? sid, styleType: st, description: m?.description || undefined, remote: !!m?.remote, value: null, css: {}, usageCount: 0 };
        found.set(sid, r);
      }
      r.usageCount++;
      if (r.value === null) {
        const w = n.size?.x ?? 100, h = n.size?.y ?? 100;
        if (st === "TEXT") { r.value = pickTypeStyle(n.style); r.css = typeStyleToCss(n.style); }
        else if (st === "EFFECT") { r.value = n.effects; r.css = effectCss(n.effects); }
        else if (st === "GRID") { r.value = n.layoutGrids; r.css = {}; }
        else {
          const paints = slot.startsWith("stroke") ? n.strokes : n.fills;
          r.value = paints;
          const bg = fillsToBackground(paints ?? [], w, h, {}, []);
          const vis = visiblePaints(paints);
          r.css = vis.length === 1 && vis[0].type === "SOLID" ? { color: toCssColor(vis[0].color, vis[0].opacity ?? 1) } : bg;
        }
        r.exampleNodeId = n.id;
      }
    }
  }
  // styles declared but unused on any node in this file
  for (const [sid, m] of Object.entries<any>(meta)) if (!found.has(sid)) found.set(sid, { id: sid, key: m.key, name: m.name, styleType: m.styleType, description: m.description || undefined, remote: !!m.remote, value: null, css: {}, usageCount: 0 });
  return [...found.values()].sort((a, b) => a.styleType.localeCompare(b.styleType) || a.name.localeCompare(b.name));
}

function pickTypeStyle(s: any) {
  if (!s) return null;
  const keys = ["fontFamily", "fontPostScriptName", "fontStyle", "fontWeight", "fontSize", "italic", "letterSpacing", "lineHeightPx", "lineHeightPercent", "lineHeightPercentFontSize", "lineHeightUnit", "textCase", "textDecoration", "paragraphSpacing", "paragraphIndent", "textAlignHorizontal", "opentypeFlags", "fontVariations"];
  const o: any = {};
  for (const k of keys) if (s[k] !== undefined) o[k] = s[k];
  return o;
}

function effectCss(effects: any[] = []): CssDecls {
  const sh: string[] = [], f: string[] = [], bf: string[] = [];
  for (const e of effects.filter((x) => x.visible !== false)) {
    const c = e.color ? toCssColor(e.color) : "";
    if (e.type === "DROP_SHADOW") sh.push(`${e.offset?.x ?? 0}px ${e.offset?.y ?? 0}px ${e.radius ?? 0}px ${e.spread ?? 0}px ${c}`);
    else if (e.type === "INNER_SHADOW") sh.push(`inset ${e.offset?.x ?? 0}px ${e.offset?.y ?? 0}px ${e.radius ?? 0}px ${e.spread ?? 0}px ${c}`);
    else if (e.type === "LAYER_BLUR") f.push(`blur(${round(e.radius / 2)}px)`);
    else if (e.type === "BACKGROUND_BLUR") bf.push(`blur(${round(e.radius / 2)}px)`);
  }
  const o: CssDecls = {};
  if (sh.length) o["box-shadow"] = sh.join(", ");
  if (f.length) o.filter = f.join(" ");
  if (bf.length) o["backdrop-filter"] = bf.join(" ");
  return o;
}

export interface BoundVariableUsage { variableId: string; fields: string[]; resolvedValues: any[]; nodeIds: string[] }

/** Every variable binding in the file with the value Figma resolved for it on that node. */
export function collectBoundVariables(file: LoadedFile): BoundVariableUsage[] {
  const map = new Map<string, BoundVariableUsage>();
  const add = (vid: string, field: string, value: any, nodeId: string) => {
    let u = map.get(vid);
    if (!u) { u = { variableId: vid, fields: [], resolvedValues: [], nodeIds: [] }; map.set(vid, u); }
    if (!u.fields.includes(field)) u.fields.push(field);
    const vs = value === undefined ? undefined : normalizeValue(value);
    if (vs !== undefined && !u.resolvedValues.some((x) => JSON.stringify(x) === JSON.stringify(vs))) u.resolvedValues.push(vs);
    if (u.nodeIds.length < 20 && !u.nodeIds.includes(nodeId)) u.nodeIds.push(nodeId);
  };
  for (const [, e] of file.index) {
    const n = e.node;
    const bv = n.boundVariables;
    if (bv) {
      for (const [field, b] of Object.entries<any>(bv)) {
        const list = Array.isArray(b) ? b : [b];
        list.forEach((alias: any, i: number) => {
          if (!alias?.id) {
            // nested, e.g. componentProperties or textRangeFills
            if (alias && typeof alias === "object") for (const [k, v] of Object.entries<any>(alias)) if (v?.id) add(v.id, `${field}.${k}`, undefined, n.id);
            return;
          }
          let value: any = n[field];
          if (Array.isArray(value)) value = value[i];
          if (field === "fills" || field === "strokes") value = n[field]?.[i]?.color;
          add(alias.id, field, value, n.id);
        });
      }
    }
    // paint-level bindings (fills[i].boundVariables.color) and effect-level bindings
    for (const slot of ["fills", "strokes", "effects"]) for (const p of n[slot] ?? []) for (const [f, a] of Object.entries<any>(p.boundVariables ?? {})) if (a?.id) add(a.id, `${slot}.${f}`, p[f], n.id);
  }
  return [...map.values()];
}

function normalizeValue(v: any): any {
  if (v && typeof v === "object" && "r" in v && "g" in v && "b" in v) return { hex: toHex(v), css: toCssColor(v) };
  return v;
}

export interface ColorUsage { hex: string; css: string; count: number; styleNames: string[]; sampleNodeIds: string[] }

export function collectColors(file: LoadedFile): ColorUsage[] {
  const styleNames: Record<string, string> = Object.fromEntries(Object.entries<any>(file.json.styles ?? {}).map(([id, s]) => [id, s.name]));
  const map = new Map<string, ColorUsage>();
  const add = (c: any, opacity: number, nodeId: string, style?: string) => {
    const css = toCssColor(c, opacity), hex = toHex(c, opacity);
    let u = map.get(hex);
    if (!u) { u = { hex, css, count: 0, styleNames: [], sampleNodeIds: [] }; map.set(hex, u); }
    u.count++;
    if (style && !u.styleNames.includes(style)) u.styleNames.push(style);
    if (u.sampleNodeIds.length < 5) u.sampleNodeIds.push(nodeId);
  };
  for (const [, e] of file.index) {
    const n = e.node;
    if (n.visible === false) continue;
    for (const slot of ["fills", "strokes"]) for (const p of visiblePaints(n[slot])) {
      const sname = styleNames[n.styles?.[slot === "fills" ? "fill" : "stroke"]];
      if (p.type === "SOLID") add(p.color, p.opacity ?? 1, n.id, sname);
      else if (p.gradientStops) for (const s of p.gradientStops) add(s.color, p.opacity ?? 1, n.id, sname);
    }
    for (const fx of n.effects ?? []) if (fx.color && fx.visible !== false) add(fx.color, 1, n.id);
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

export interface FontUsage { family: string; postScriptName?: string; style?: string; weight: number; italic: boolean; sizes: number[]; count: number; googleFontsUrl: string }

export function collectFonts(file: LoadedFile): FontUsage[] {
  const map = new Map<string, FontUsage>();
  const add = (s: any) => {
    if (!s?.fontFamily) return;
    const italic = !!s.italic || /italic/i.test(s.fontStyle ?? "");
    const k = `${s.fontFamily}|${s.fontWeight}|${italic}`;
    let u = map.get(k);
    if (!u) {
      u = { family: s.fontFamily, postScriptName: s.fontPostScriptName ?? undefined, style: s.fontStyle, weight: s.fontWeight ?? 400, italic, sizes: [], count: 0, googleFontsUrl: "" };
      map.set(k, u);
    }
    u.count++;
    if (s.fontSize && !u.sizes.includes(s.fontSize)) u.sizes.push(s.fontSize);
  };
  for (const [, e] of file.index) {
    const n = e.node;
    if (n.type !== "TEXT") continue;
    add(n.style);
    for (const o of Object.values<any>(n.styleOverrideTable ?? {})) add({ ...n.style, ...o });
  }
  const fams = new Map<string, Set<string>>();
  for (const u of map.values()) { u.sizes.sort((a, b) => a - b); const s = fams.get(u.family) ?? new Set(); s.add(`${u.italic ? 1 : 0},${u.weight}`); fams.set(u.family, s); }
  for (const u of map.values()) {
    const fam = encodeURIComponent(u.family).replace(/%20/g, "+");
    const axes = [...fams.get(u.family)!].sort();
    u.googleFontsUrl = `https://fonts.googleapis.com/css2?family=${fam}:ital,wght@${axes.join(";")}&display=swap`;
  }
  return [...map.values()].sort((a, b) => a.family.localeCompare(b.family) || a.weight - b.weight);
}

/** Map Figma local variables API payload (Enterprise) to a flat token list. */
export function variablesToTokens(payload: any) {
  const vars: Record<string, any> = payload?.meta?.variables ?? {};
  const cols: Record<string, any> = payload?.meta?.variableCollections ?? {};
  const out: any[] = [];
  for (const v of Object.values<any>(vars)) {
    const col = cols[v.variableCollectionId];
    const values: Record<string, any> = {};
    for (const [modeId, val] of Object.entries<any>(v.valuesByMode ?? {})) {
      const mode = col?.modes?.find((m: any) => m.modeId === modeId)?.name ?? modeId;
      values[mode] = val?.type === "VARIABLE_ALIAS" ? { alias: vars[val.id]?.name ?? val.id } : normalizeValue(val);
    }
    out.push({ id: v.id, name: v.name, collection: col?.name, type: v.resolvedType, description: v.description || undefined, scopes: v.scopes, codeSyntax: v.codeSyntax, valuesByMode: values, cssVar: `--${slug((col?.name ? col.name + "-" : "") + v.name.replace(/\//g, "-"))}` });
  }
  return out;
}

/** Render resolved styles (and optionally variables) as CSS custom properties. */
export function tokensToCss(styles: ResolvedStyle[], variables: any[] = []): string {
  const lines: string[] = [":root {"];
  for (const s of styles) {
    if (s.value === null) continue;
    const base = `--${slug(s.name.replace(/\//g, "-"))}`;
    if (s.styleType === "FILL" && s.css.color) lines.push(`  ${base}: ${s.css.color};`);
    else if (s.styleType === "FILL" && s.css.background) lines.push(`  ${base}: ${s.css.background};`);
    else if (s.styleType === "EFFECT") for (const [k, v] of Object.entries(s.css)) lines.push(`  ${base}${k === "box-shadow" ? "" : "-" + k}: ${v};`);
    else if (s.styleType === "TEXT") {
      const v = s.value;
      const lh = s.css["line-height"] ?? "normal";
      lines.push(`  ${base}: ${v.italic ? "italic " : ""}${v.fontWeight} ${v.fontSize}px/${lh} "${v.fontFamily}";`);
      if (s.css["letter-spacing"]) lines.push(`  ${base}-letter-spacing: ${s.css["letter-spacing"]};`);
    }
  }
  const modes = new Set<string>();
  variables.forEach((v) => Object.keys(v.valuesByMode).forEach((m) => modes.add(m)));
  const fmtVal = (val: any, type: string) => (val?.css ? val.css : val?.alias ? `var(--${slug(val.alias.replace(/\//g, "-"))})` : type === "FLOAT" ? `${val}` : typeof val === "string" ? `"${val}"` : JSON.stringify(val));
  const first = [...modes][0];
  for (const v of variables) if (first && v.valuesByMode[first] !== undefined) lines.push(`  ${v.cssVar}: ${fmtVal(v.valuesByMode[first], v.type)};`);
  lines.push("}");
  for (const m of [...modes].slice(1)) {
    lines.push(`[data-theme="${slug(m)}"] {`);
    for (const v of variables) if (v.valuesByMode[m] !== undefined) lines.push(`  ${v.cssVar}: ${fmtVal(v.valuesByMode[m], v.type)};`);
    lines.push("}");
  }
  return lines.join("\n");
}


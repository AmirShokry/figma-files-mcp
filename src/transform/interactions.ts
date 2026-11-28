import type { LoadedFile } from "../client/file-store.js";
import { nodeToCss, CssDecls } from "./css.js";
import { easingToCss, round } from "./util.js";

// ---------------- prototype ----------------

export function describeTransition(t: any) {
  if (!t) return { type: "INSTANT", css: null as string | null };
  const e = easingToCss(t.easing);
  const durationMs = e.durationOverrideMs ?? Math.round((t.duration ?? 0.3) * 1000);
  return {
    type: t.type, direction: t.direction, matchLayers: t.matchLayers, durationMs,
    easing: t.easing?.type, easingCss: e.css, note: e.note,
    css: `${durationMs}ms ${e.css}`,
  };
}

function screenOf(file: LoadedFile, id: string): any | null {
  // top-level frame on its page (prototype "screen"); sections are skipped; null for pages
  if (!file.entry(id)) return null;
  const chain = [...file.ancestors(id), file.node(id)];
  return chain.find((n) => n.type !== "SECTION" && n.type !== "CANVAS" && n.type !== "DOCUMENT") ?? null;
}

export interface PrototypeEdge {
  fromNodeId: string; fromName: string; fromScreenId: string | null; fromScreenName: string | null;
  trigger: any; action: string; navigation?: string;
  destinationId?: string; destinationName?: string; destinationScreenId?: string | null;
  url?: string; transition?: any; overlay?: any; extra?: any;
}

const TRIGGER_DOM: Record<string, string> = {
  ON_CLICK: "click", ON_HOVER: "mouseenter (revert on mouseleave)", ON_PRESS: "pointerdown (revert on pointerup)", ON_DRAG: "drag",
  MOUSE_ENTER: "mouseenter", MOUSE_LEAVE: "mouseleave", MOUSE_UP: "mouseup", MOUSE_DOWN: "mousedown", AFTER_TIMEOUT: "setTimeout",
  ON_KEY_DOWN: "keydown", ON_MEDIA_HIT: "media timeupdate", ON_MEDIA_END: "media ended",
};

export function collectInteractions(file: LoadedFile, rootId?: string): PrototypeEdge[] {
  const edges: PrototypeEdge[] = [];
  const visit = (n: any) => {
    const list: any[] = n.interactions ?? [];
    for (const it of list) {
      const trig = { ...it.trigger, dom: TRIGGER_DOM[it.trigger?.type] };
      for (const a of it.actions ?? []) edges.push(...actionEdges(file, n, trig, a));
    }
    // legacy: transitionNodeID without interactions
    if (!list.length && n.transitionNodeID) {
      edges.push(...actionEdges(file, n, { type: "ON_CLICK", dom: "click" }, { type: "NODE", destinationId: n.transitionNodeID, navigation: "NAVIGATE", transition: n.transitionDuration ? { type: "DISSOLVE", duration: n.transitionDuration / 1000, easing: n.transitionEasing ? { type: n.transitionEasing } : undefined } : null }));
    }
    for (const c of n.children ?? []) visit(c);
  };
  visit(rootId ? file.node(rootId) : file.document);
  return edges;
}

function actionEdges(file: LoadedFile, n: any, trigger: any, a: any): PrototypeEdge[] {
  if (!a) return [];
  const scr = screenOf(file, n.id);
  const base = { fromNodeId: n.id, fromName: n.name, fromScreenId: scr?.id ?? null, fromScreenName: scr?.name ?? null, trigger };
  if (a.type === "CONDITIONAL") {
    return (a.conditionalBlocks ?? []).flatMap((b: any) => (b.actions ?? []).flatMap((x: any) => actionEdges(file, n, { ...trigger, condition: b.condition ?? "else" }, x)));
  }
  const e: PrototypeEdge = { ...base, action: a.type };
  if (a.type === "NODE") {
    e.navigation = a.navigation;
    e.destinationId = a.destinationId ?? undefined;
    const d = a.destinationId ? file.entry(a.destinationId)?.node : null;
    e.destinationName = d?.name;
    e.destinationScreenId = a.destinationId && d ? screenOf(file, a.destinationId)?.id ?? null : null;
    e.transition = describeTransition(a.transition);
    if (a.navigation === "OVERLAY" || a.navigation === "SWAP") {
      e.overlay = { relativePosition: a.overlayRelativePosition, positionType: d?.overlayPositionType, background: d?.overlayBackground, backgroundInteraction: d?.overlayBackgroundInteraction };
    }
    const extra: any = {};
    for (const k of ["preserveScrollPosition", "resetScrollPosition", "resetVideoPosition", "resetInteractiveComponents"]) if (a[k] !== undefined) extra[k] = a[k];
    if (Object.keys(extra).length) e.extra = extra;
  } else if (a.type === "URL") { e.url = a.url; e.extra = { openInNewTab: a.openInNewTab }; }
  else if (a.type === "SET_VARIABLE" || a.type === "SET_VARIABLE_MODE") e.extra = { variableId: a.variableId, value: a.variableValue, collectionId: a.variableCollectionId, modeId: a.variableModeId };
  else if (a.type === "UPDATE_MEDIA_RUNTIME") e.extra = { mediaAction: a.mediaAction, destinationId: a.destinationId };
  return [e];
}

/** Flows per page: starting points + reachable screens (BFS) + all edges. */
export function prototypeFlows(file: LoadedFile, pageId?: string) {
  const pages = file.pages.filter((p) => !pageId || p.id === pageId);
  return pages.map((page) => {
    const edges = collectInteractions(file, page.id);
    const starts = (page.flowStartingPoints ?? []).map((f: any) => ({ nodeId: f.nodeId, name: f.name }));
    if (!starts.length && page.prototypeStartNodeID) starts.push({ nodeId: page.prototypeStartNodeID, name: "Prototype start" });
    const byScreen = new Map<string, PrototypeEdge[]>();
    for (const e of edges) if (e.fromScreenId) { const l = byScreen.get(e.fromScreenId) ?? []; l.push(e); byScreen.set(e.fromScreenId, l); }
    const flows = starts.map((s: any) => {
      const seen: string[] = [];
      const q = [s.nodeId];
      while (q.length) {
        const id = q.shift()!;
        if (seen.includes(id)) continue;
        seen.push(id);
        for (const e of byScreen.get(id) ?? []) if (e.destinationScreenId && !seen.includes(e.destinationScreenId)) q.push(e.destinationScreenId);
      }
      return { name: s.name, startNodeId: s.nodeId, screens: seen.map((id) => ({ id, name: file.entry(id)?.node.name })) };
    });
    const nameOf = (id?: string | null) => (id ? file.entry(id)?.node.name ?? id : "?");
    const summary = edges.map((e) => {
      const what = e.action === "NODE" ? `${e.navigation} -> "${e.destinationName ?? e.destinationId}"` : e.action === "URL" ? `open ${e.url}` : e.action;
      const tr = e.transition?.type && e.transition.type !== "INSTANT" ? ` [${e.transition.type} ${e.transition.durationMs}ms ${e.transition.easing ?? ""}]` : "";
      return `${nameOf(e.fromScreenId)} › "${e.fromName}" (${e.fromNodeId}) on ${e.trigger?.type}${e.trigger?.timeout ? ` ${e.trigger.timeout}ms` : ""}${e.trigger?.delay ? ` delay ${e.trigger.delay}ms` : ""}: ${what}${tr}`;
    });
    return { pageId: page.id, pageName: page.name, prototypeDevice: page.prototypeDevice, flows, edgeCount: edges.length, summary, edges };
  });
}

// ---------------- component states ----------------

const STATE_MAP: Array<[RegExp, string]> = [
  [/^(hover(ed)?|mouse ?over)$/i, ":hover"],
  [/^(press(ed)?|active|down|tap(ped)?|click(ed)?)$/i, ":active"],
  [/^(focus(ed)?|focus[- ]visible|keyboard focus)$/i, ":focus-visible"],
  [/^(disabled?|inactive)$/i, ":disabled"],
  [/^(selected|checked|on|true)$/i, "[aria-checked=\"true\"], :checked"],
  [/^(error|invalid|danger)$/i, "[aria-invalid=\"true\"]"],
  [/^(loading|busy)$/i, "[aria-busy=\"true\"]"],
  [/^(visited)$/i, ":visited"],
  [/^(default|rest|normal|idle|enabled|base|off|false)$/i, ""],
];
const STATE_PROP = /^(state|states|status|interaction|mode|type)$/i;

export function pseudoFor(value: string): string | null {
  for (const [re, sel] of STATE_MAP) if (re.test(value.trim())) return sel;
  return null;
}

function parseVariantName(name: string): Record<string, string> {
  const o: Record<string, string> = {};
  for (const part of name.split(",")) { const [k, ...v] = part.split("="); if (v.length) o[k.trim()] = v.join("=").trim(); }
  return o;
}

/** Walk two variant trees in parallel (matched by layer name+index) and diff their CSS. */
function diffTrees(file: LoadedFile, a: any, b: any, pa: any | null, pb: any | null, path: string, out: Array<{ path: string; nodeId: string; css: CssDecls; removed: string[]; visibility?: string; text?: string }>) {
  const ca = nodeToCss(a, pa).css, cb = nodeToCss(b, pb).css;
  // ignore positioning of the root (variants sit at different canvas positions)
  if (!pa) for (const k of ["left", "top", "right", "bottom", "position", "translate"]) { delete ca[k]; delete cb[k]; }
  const changed: CssDecls = {}; const removed: string[] = [];
  for (const [k, v] of Object.entries(cb)) if (ca[k] !== v) changed[k] = v;
  for (const k of Object.keys(ca)) if (!(k in cb)) removed.push(k);
  const vis = (a.visible !== false) !== (b.visible !== false) ? (b.visible === false ? "hidden" : "shown") : undefined;
  const text = a.type === "TEXT" && b.type === "TEXT" && a.characters !== b.characters ? b.characters : undefined;
  // applied style changes (e.g. "Text/Primary" -> "Text/Inverse"): the most useful signal for theming
  const styleName = (id?: string) => (id ? file.json.styles?.[id]?.name ?? id : undefined);
  const styles: Record<string, string> = {};
  for (const slot of new Set([...Object.keys(a.styles ?? {}), ...Object.keys(b.styles ?? {})])) {
    if (a.styles?.[slot] !== b.styles?.[slot]) styles[slot] = `${styleName(a.styles?.[slot]) ?? "none"} -> ${styleName(b.styles?.[slot]) ?? "none"}`;
  }
  const styleChanges = Object.keys(styles).length ? styles : undefined;
  if (Object.keys(changed).length || removed.length || vis || text || styleChanges) out.push({ path, nodeId: b.id, css: changed, removed, visibility: vis, text, styleChanges } as any);
  const kb: any[] = b.children ?? [];
  const used = new Set<any>();
  (a.children ?? []).forEach((c: any, i: number) => {
    const m = kb.find((x) => x.name === c.name && !used.has(x)) ?? (kb[i]?.type === c.type && !used.has(kb[i]) ? kb[i] : undefined);
    if (m) { used.add(m); diffTrees(file, c, m, a, b, `${path} > ${c.name}`, out); }
    else out.push({ path: `${path} > ${c.name}`, nodeId: c.id, css: {}, removed: [], visibility: "removed in this state" });
  });
  for (const x of kb) if (!used.has(x)) out.push({ path: `${path} > ${x.name}`, nodeId: x.id, css: x.visible === false ? {} : nodeToCss(x, b).css, removed: [], visibility: x.visible === false ? "added (hidden)" : "added in this state" });
}

/**
 * For a COMPONENT_SET: default variant CSS + per-state CSS diffs mapped to pseudo-classes,
 * plus the transitions declared by ON_HOVER / ON_PRESS / ON_CLICK -> CHANGE_TO interactions (interactive components).
 */
const INTERACTION_TOKEN = /^(hover(ed)?|press(ed)?|active|down|focus(ed)?|disabled?|sel(ected)?|empty|error|invalid|loading)$/i;
/** "Checkbox w. label – ON, DISABLED" -> { base: "Checkbox w. label", tokens: ["ON", "DISABLED"] } (pre-variants naming convention). */
function splitStateName(name: string) {
  const m = name.match(/^(.*?)\s+[–—-]\s+([^–—]+)$/);
  if (!m) return { base: name.trim(), tokens: [] as string[] };
  return { base: m[1].trim(), tokens: m[2].split(/\s*,\s*/).filter(Boolean) };
}

export function componentStates(file: LoadedFile, setId: string, opts: { property?: string; maxGroups?: number } = {}) {
  let set = file.node(setId);
  let source: "variants" | "naming-convention" = "variants";
  let defs: Record<string, any>;
  let variants: any[];
  let props: Array<{ node: any; props: Record<string, string> }>;
  if (set.type === "COMPONENT" || set.type === "INSTANCE") {
    const compId = set.type === "INSTANCE" ? set.componentId : set.id;
    const comp = file.entry(compId)?.node;
    const parent = comp ? file.parentOf(comp.id) : null;
    if (parent?.type === "COMPONENT_SET") set = parent;
    else if (comp && parent) {
      // Older files: states are sibling components named "<Base> – HOVER", "<Base> – ON, DISABLED", ...
      const { base } = splitStateName(comp.name);
      const sibs = (parent.children ?? []).filter((c: any) => c.type === "COMPONENT" && splitStateName(c.name).base === base);
      if (sibs.length < 2) throw new Error(`Node ${setId} is not part of a component set and has no sibling state components named "${base} – <STATE>". Instances of remote library components can't be resolved locally.`);
      source = "naming-convention";
      variants = sibs;
      props = sibs.map((s: any) => {
        const t = splitStateName(s.name).tokens;
        const st = t.filter((x) => INTERACTION_TOKEN.test(x)), other = t.filter((x) => !INTERACTION_TOKEN.test(x));
        return { node: s, props: { State: st.length ? st.join(", ") : "Default", ...(other.length ? { Variant: other.join(", ") } : {}) } };
      });
      const opts = [...new Set(props.map((p) => p.props.State))];
      defs = { State: { type: "VARIANT", defaultValue: "Default", variantOptions: opts } };
      const vopts = [...new Set(props.map((p) => p.props.Variant).filter(Boolean))];
      if (vopts.length) defs.Variant = { type: "VARIANT", defaultValue: vopts[0], variantOptions: vopts };
      set = { id: parent.id, name: base, type: "COMPONENT_SET (implicit)", children: sibs };
    } else throw new Error(`Node ${setId} is not part of a component set (no variants). Instances of remote library components can't be resolved locally.`);
  }
  if (source === "variants") {
    if (set.type !== "COMPONENT_SET") throw new Error(`Node ${setId} is a ${set.type}, expected COMPONENT_SET, COMPONENT or INSTANCE`);
    defs = set.componentPropertyDefinitions ?? {};
    variants = (set.children ?? []).filter((c: any) => c.type === "COMPONENT");
    props = variants.map((v) => ({ node: v, props: parseVariantName(v.name) }));
  }
  defs = defs!; variants = variants!; props = props!;
  // An "interaction state" property: most of its non-default values are UI states (hover/pressed/focus/disabled...).
  // This avoids e.g. "State = Focus | Short Break | Long Break" (app modes) being mistaken for :focus.
  const isInteractionProp = (k: string) => {
    const d = defs[k];
    if (d?.type !== "VARIANT") return false;
    const vals = (d.variantOptions ?? []).filter((o: string) => o !== d.defaultValue);
    const hits = vals.filter((o: string) => o.split(/\s*,\s*/).every((t) => INTERACTION_TOKEN.test(t) || (pseudoFor(t) ?? "") !== ""));
    return vals.length > 0 && hits.length / vals.length >= 0.5;
  };
  const variantKeys = Object.keys(defs).filter((k) => defs[k].type === "VARIANT");
  const detected = variantKeys.find((k) => STATE_PROP.test(k.replace(/#.*$/, "")) && isInteractionProp(k)) ?? variantKeys.find(isInteractionProp);
  let stateKey: string | undefined = detected;
  if (opts.property) {
    stateKey = variantKeys.find((k) => k.toLowerCase() === opts.property!.toLowerCase());
    if (!stateKey) throw new Error(`Variant property "${opts.property}" not found. Available: ${variantKeys.join(", ")}`);
  }
  const asPseudo = stateKey !== undefined && stateKey === detected;
  const defaultProps: Record<string, string> = Object.fromEntries(Object.entries<any>(defs).filter(([, d]) => d.type === "VARIANT").map(([k, d]) => [k, d.defaultValue]));

  // interactive-component transitions (CHANGE_TO between variants)
  const transitions: any[] = [];
  for (const v of variants) {
    const walk = (n: any) => {
      for (const it of n.interactions ?? []) for (const a of it.actions ?? []) if (a?.type === "NODE" && a.navigation === "CHANGE_TO") {
        const dest = variants.find((x) => x.id === a.destinationId);
        transitions.push({ from: v.name, to: dest?.name ?? a.destinationId, trigger: it.trigger?.type, delayMs: it.trigger?.delay, timeoutMs: it.trigger?.timeout, onLayer: n.name, transition: describeTransition(a.transition) });
      }
      for (const c of n.children ?? []) walk(c);
    };
    walk(v);
  }

  const groups: any[] = [];
  if (stateKey) {
    // group variants by all non-state props
    const others = (p: Record<string, string>) => Object.entries(p).filter(([k]) => k !== stateKey).map(([k, v]) => `${k}=${v}`).join(", ");
    const byGroup = new Map<string, typeof props>();
    for (const p of props) { const g = others(p.props); byGroup.set(g, [...(byGroup.get(g) ?? []), p]); }
    const key = stateKey;
    const attr = (v: string) => `[data-${key.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}="${v.toLowerCase().replace(/"/g, "")}"]`;
    // prefer the group made of default values for the other properties, so the first group is the canonical one
    const entries = [...byGroup.entries()].sort(([, a], [, b]) => score(b[0].props) - score(a[0].props));
    function score(p: Record<string, string>) { return Object.entries(p).filter(([k, v]) => k !== key && defaultProps[k] === v).length; }
    const maxGroups = opts.maxGroups ?? 4;
    for (const [g, list] of entries.slice(0, maxGroups)) {
      const base = (asPseudo ? list.find((p) => pseudoFor(p.props[key] ?? "") === "") : undefined) ?? list.find((p) => p.props[key] === defaultProps[key]) ?? list[0];
      const baseCss = nodeToCss(base.node, null).css;
      const states = list.filter((p) => p !== base).map((p) => {
        const diffs: any[] = [];
        diffTrees(file, base.node, p.node, null, null, "root", diffs);
        const val = p.props[key] ?? "";
        const tr = transitions.find((t) => t.from === base.node.name && t.to === p.node.name);
        const pseudo = asPseudo ? val.split(/\s*,\s*/).map((v: string) => pseudoFor(v) || attr(v)).join("") : attr(val);
        return { value: val, pseudo, variantId: p.node.id, variantName: p.node.name, transition: tr?.transition ?? null, trigger: tr?.trigger ?? null, changes: diffs };
      });
      groups.push({ variantGroup: g || "(single)", baseVariant: { id: base.node.id, name: base.node.name, css: baseCss }, states });
    }
    if (entries.length > maxGroups) groups.push({ omittedGroups: entries.length - maxGroups, note: `call again with maxGroups=${entries.length} to diff every combination of the other properties` });
  }
  return {
    source,
    componentSet: { id: set.id, name: set.name, description: file.json.componentSets?.[set.id]?.description },
    propertyDefinitions: defs,
    stateProperty: stateKey ?? null,
    stateMappedToPseudoClasses: asPseudo,
    note: !stateKey ? `No interaction-state variant property (hover/pressed/focus/disabled...) detected. Pass property=<one of: ${variantKeys.join(", ")}> to get CSS diffs for that property (e.g. a theme or size).` : undefined,
    variants: props.length > 60 ? `${props.length} variants (list omitted; see propertyDefinitions)` : props.map((p) => ({ id: p.node.id, name: p.node.name, props: p.props })),
    interactiveTransitions: transitions,
    stateGroups: groups,
    cssExample: groups.length && groups[0].baseVariant ? statesToCss(set.name, groups[0], transitions) : null,
  };
}

function statesToCss(name: string, g: any, transitions: any[]) {
  const NL = String.fromCharCode(10);
  const cls = "." + name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const tr = transitions.find((t) => t.transition?.css);
  const decl = (css: Record<string, string>) => Object.entries(css).map(([k, v]) => "  " + k + ": " + v + ";").join(NL);
  const rule = (sel: string, b: string) => sel + " {" + NL + b + NL + "}" + NL;
  const baseCss = Object.fromEntries(Object.entries<string>(g.baseVariant.css).filter(([k]) => !["left", "top", "position"].includes(k)));
  let s = rule(cls, decl(baseCss) + (tr ? NL + "  transition: all " + tr.transition.css + ";" : ""));
  for (const st of g.states) {
    const sel = st.pseudo.split(",").map((p: string) => cls + p.trim()).join(", ");
    for (const c of st.changes) {
      const layer = c.path.replace(/^root( > )?/, "");
      const sub = layer ? " /* layer: " + layer + " */" : "";
      if (c.visibility === "added (hidden)") continue;
      if (c.visibility === "added in this state") { s += "/* " + sel + ": layer \"" + layer + "\" exists only in this state; render it conditionally with:" + NL + decl(c.css) + NL + "*/" + NL; continue; }
      if (c.visibility === "removed in this state" || c.visibility === "hidden") { s += rule(sel + sub, "  display: none;"); continue; }
      const removed = (c.removed ?? []).map((k: string) => "  " + k + ": " + (k === "background" ? "none" : "initial") + ";");
      const b = [decl(c.css), ...removed].filter(Boolean).join(NL);
      if (b) s += rule(sel + sub, b);
    }
  }
  return s;
}

export function componentsSummary(file: LoadedFile) {
  const comps = file.json.components ?? {}, sets = file.json.componentSets ?? {};
  const local: any[] = [];
  for (const [, e] of file.index) {
    const n = e.node;
    if (n.type === "COMPONENT_SET") local.push({ id: n.id, type: n.type, name: n.name, description: sets[n.id]?.description || undefined, key: sets[n.id]?.key, properties: summarizeDefs(n.componentPropertyDefinitions), variantCount: (n.children ?? []).length, page: file.pageOf(n.id)?.name });
    else if (n.type === "COMPONENT" && file.parentOf(n.id)?.type !== "COMPONENT_SET") local.push({ id: n.id, type: n.type, name: n.name, description: comps[n.id]?.description || undefined, key: comps[n.id]?.key, properties: summarizeDefs(n.componentPropertyDefinitions), page: file.pageOf(n.id)?.name, size: n.size ? `${round(n.size.x)}x${round(n.size.y)}` : undefined });
  }
  const remote = Object.entries<any>(comps).filter(([id, c]) => c.remote || !file.entry(id)).map(([id, c]) => ({ id, name: c.name, key: c.key, description: c.description || undefined, componentSetId: c.componentSetId, remote: true }));
  const instanceCounts: Record<string, number> = {};
  for (const [, e] of file.index) if (e.node.type === "INSTANCE") instanceCounts[e.node.componentId] = (instanceCounts[e.node.componentId] ?? 0) + 1;
  return { local, remote, instanceCounts };
}

function summarizeDefs(d: any) {
  if (!d) return undefined;
  return Object.fromEntries(Object.entries<any>(d).map(([k, v]) => [k, v.type === "VARIANT" ? { type: v.type, default: v.defaultValue, options: v.variantOptions } : { type: v.type, default: v.defaultValue, preferredValues: v.preferredValues }]));
}

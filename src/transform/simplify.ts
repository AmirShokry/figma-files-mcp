import type { LoadedFile } from "../client/file-store.js";
import { nodeToCss, CssContext } from "./css.js";
import { round } from "./util.js";

export interface SimplifyOptions { depth?: number; includeCss?: boolean; includeHidden?: boolean; css?: CssContext; maxChars?: number }

export function simplifyNode(file: LoadedFile, id: string, opts: SimplifyOptions = {}): { tree: any; truncatedAtDepth?: number } {
  const maxChars = opts.maxChars ?? 60_000;
  let depth = opts.depth ?? 4;
  for (;;) {
    const tree = build(file, file.node(id), file.parentOf(id), 0, depth, opts);
    const size = JSON.stringify(tree).length;
    if (size <= maxChars || depth <= 0) return { tree, truncatedAtDepth: depth < (opts.depth ?? 4) ? depth : undefined };
    depth--;
  }
}

function build(file: LoadedFile, n: any, parent: any, d: number, maxDepth: number, opts: SimplifyOptions): any {
  const styles: Record<string, string> = {};
  for (const [slot, sid] of Object.entries<string>(n.styles ?? {})) styles[slot] = file.json.styles?.[sid]?.name ?? sid;
  const o: any = { id: n.id, name: n.name, type: n.type };
  if (n.visible === false) o.visible = false;
  const b = n.absoluteBoundingBox, pb = parent?.absoluteBoundingBox;
  if (n.size || b) o.size = { w: round(n.size?.x ?? b.width), h: round(n.size?.y ?? b.height) };
  if (b && pb) o.pos = { x: round(b.x - pb.x), y: round(b.y - pb.y) };
  if (n.type === "TEXT") o.text = n.characters;
  if (Object.keys(styles).length) o.styles = styles;
  if (n.type === "INSTANCE") {
    const c = file.json.components?.[n.componentId];
    o.component = { id: n.componentId, name: c?.name, set: c?.componentSetId ? file.json.componentSets?.[c.componentSetId]?.name : undefined, remote: c?.remote || undefined };
    if (n.componentProperties) o.component.props = Object.fromEntries(Object.entries<any>(n.componentProperties).map(([k, v]) => [k, v.value]));
  }
  if (n.type === "COMPONENT_SET" || n.type === "COMPONENT") if (n.componentPropertyDefinitions) o.propertyDefinitions = Object.fromEntries(Object.entries<any>(n.componentPropertyDefinitions).map(([k, v]) => [k, v.variantOptions ? `${v.type}: ${v.variantOptions.join(" | ")} (default ${v.defaultValue})` : `${v.type} (default ${JSON.stringify(v.defaultValue)})`]));
  if (n.interactions?.length) o.interactions = n.interactions.map((i: any) => `${i.trigger?.type} -> ${(i.actions ?? []).map((a: any) => a ? (a.type === "NODE" ? `${a.navigation} ${file.entry(a.destinationId)?.node.name ?? a.destinationId}` : a.type) : "none").join(", ")}`);
  if (n.boundVariables && Object.keys(n.boundVariables).length) o.boundVariables = Object.keys(n.boundVariables);
  if (n.explicitVariableModes) o.variableModes = n.explicitVariableModes;
  if (n.exportSettings?.length) o.exportSettings = n.exportSettings.map((e: any) => `${e.format}${e.suffix ? " " + e.suffix : ""} ${e.constraint?.type ?? ""}${e.constraint?.value ?? ""}`.trim());
  if (opts.includeCss !== false) {
    const r = nodeToCss(n, parent, opts.css ?? {});
    o.css = r.css;
    if (r.notes.length) o.notes = r.notes;
  }
  const kids = (n.children ?? []).filter((c: any) => opts.includeHidden || c.visible !== false);
  if (kids.length) {
    if (n.type === "BOOLEAN_OPERATION") o.childrenOmitted = `${kids.length} boolean operands (the shape is the BOOLEAN_OPERATION's own geometry)`;
    else if (d >= maxDepth) {
      // stubs keep the tree navigable without blowing the size budget
      o.childStubs = kids.slice(0, 300).map((c: any) => ({ id: c.id, name: c.name, type: c.type }));
      o.childrenOmitted = `${kids.length} children shown as stubs; call figma_get_node on a child id for details`;
    }
    else o.children = kids.map((c: any) => build(file, c, n, d + 1, maxDepth, opts));
  }
  const hidden = (n.children ?? []).length - kids.length;
  if (hidden > 0) o.hiddenChildren = hidden;
  return o;
}

/** Raw Figma JSON for a node, optionally without the (large) vector geometry. */
export function rawNode(file: LoadedFile, id: string, opts: { depth?: number; geometry?: boolean } = {}) {
  const strip = (n: any, d: number): any => {
    const { children, fillGeometry, strokeGeometry, ...rest } = n;
    const o: any = { ...rest };
    if (opts.geometry) { if (fillGeometry) o.fillGeometry = fillGeometry; if (strokeGeometry) o.strokeGeometry = strokeGeometry; }
    if (children) o.children = d < (opts.depth ?? 2) ? children.map((c: any) => strip(c, d + 1)) : `${children.length} children omitted`;
    return o;
  };
  return strip(file.node(id), 0);
}

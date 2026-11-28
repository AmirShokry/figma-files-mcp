import type { LoadedFile } from "../client/file-store.js";
import { nodeToCss, isVectorLike, cssToString, CssContext } from "./css.js";
import { nodeToSvg } from "./svg.js";
import { textToHtml } from "./text.js";
import { slug } from "./util.js";

export interface CodegenOptions extends CssContext { maxDepth?: number; inlineSvg?: boolean }

/** True for nodes that are purely vector artwork (icons/illustrations): render as one inline SVG. */
export function isIconLike(n: any): boolean {
  if (isVectorLike(n)) return true;
  if (!["FRAME", "GROUP", "INSTANCE", "COMPONENT"].includes(n.type)) return false;
  const kids: any[] = (n.children ?? []).filter((c: any) => c.visible !== false);
  if (!kids.length) return false;
  if (n.layoutMode && n.layoutMode !== "NONE" && (n.paddingLeft || n.itemSpacing)) return false;
  const all = (x: any): boolean => isVectorLike(x) || (["GROUP", "FRAME", "INSTANCE", "COMPONENT"].includes(x.type) && (x.children ?? []).every(all)) || (x.type === "RECTANGLE" && !(x.fills ?? []).some((f: any) => f.type === "IMAGE"));
  const hasVector = (x: any): boolean => isVectorLike(x) || (x.children ?? []).some(hasVector);
  return kids.every(all) && kids.some(hasVector);
}

export function generateCode(file: LoadedFile, rootId: string, opts: CodegenOptions = {}) {
  const rules: string[] = [];
  const notes: string[] = [];
  const used = new Map<string, number>();
  const svgs: Array<{ nodeId: string; name: string }> = [];
  const cls = (n: any) => {
    let base = slug(n.name);
    if (!/^[a-z_]/.test(base)) base = `${n.type === "TEXT" ? "text" : n.type.toLowerCase().replace(/_/g, "-")}-${base}`.replace(/-node$/, "");
    const k = used.get(base) ?? 0; used.set(base, k + 1);
    return k ? `${base}-${k + 1}` : base;
  };
  const maxDepth = opts.maxDepth ?? 30;

  const emit = (n: any, parent: any | null, depth: number, indent: string): string => {
    if (n.visible === false) return "";
    const c = cls(n);
    const { css, notes: nn } = nodeToCss(n, parent, opts);
    nn.forEach((x) => notes.push(`.${c}: ${x}`));
    const attrs = [`class="${c}"`, `data-figma-id="${n.id}"`];
    if (n.type === "INSTANCE") attrs.push(`data-component="${(file.json.components?.[n.componentId]?.name ?? n.componentId).replace(/"/g, "&quot;")}"`);
    for (const it of n.interactions ?? []) for (const a of it.actions ?? []) {
      if (!a) continue;
      const tgt = a.type === "NODE" ? `${a.navigation}:${file.entry(a.destinationId)?.node.name ?? a.destinationId}` : a.type === "URL" ? `URL:${a.url}` : a.type;
      attrs.push(`data-on-${(it.trigger?.type ?? "event").toLowerCase().replace(/_/g, "-")}="${String(tgt).replace(/"/g, "&quot;")}"`);
    }
    if (opts.inlineSvg !== false && isIconLike(n)) {
      const { svg, notes: sn } = nodeToSvg(file, n.id, { imageUrl: opts.imageUrl, imageSize: opts.imageSize, bounds: "node" });
      sn.forEach((x) => notes.push(`.${c} (svg): ${x}`));
      const keep: Record<string, string> = {};
      for (const k of ["position", "left", "top", "right", "bottom", "width", "height", "flex", "flex-shrink", "align-self", "transform", "opacity", "translate", "mix-blend-mode", "filter"]) if (css[k]) keep[k] = css[k];
      keep.display = "block";
      rules.push(cssToString(`.${c}`, keep));
      svgs.push({ nodeId: n.id, name: n.name });
      return `${indent}${svg.replace("<svg ", `<svg ${attrs.join(" ")} `)}\n`;
    }
    rules.push(cssToString(`.${c}`, css));
    if (n.type === "TEXT") {
      const tag = /^h[1-6]$/i.test(n.name) ? n.name.toLowerCase() : "p";
      return `${indent}<${tag} ${attrs.join(" ")}>${textToHtml(n)}</${tag}>\n`;
    }
    const kids = (n.children ?? []).filter((k: any) => k.visible !== false);
    const isImg = (n.fills ?? []).some((f: any) => f.type === "IMAGE" && f.visible !== false);
    if (isImg) attrs.push(`role="img" aria-label="${n.name.replace(/"/g, "&quot;")}"`);
    if (!kids.length || depth >= maxDepth) {
      if (kids.length) notes.push(`.${c}: children truncated at depth ${maxDepth}`);
      return `${indent}<div ${attrs.join(" ")}></div>\n`;
    }
    // masks: a mask child clips following siblings — flag it
    if (kids.some((k: any) => k.isMask && k.visible !== false)) notes.push(`.${c}: contains a mask layer; following siblings are clipped by it (render as SVG for exactness)`);
    let inner = "";
    for (const k of kids) inner += emit(k, n, depth + 1, indent + "  ");
    return `${indent}<div ${attrs.join(" ")}>\n${inner}${indent}</div>\n`;
  };

  const root = file.node(rootId);
  // the root is emitted standalone (no offsets inside its original parent)
  const html = emit(root, null, 0, "");
  // Figma sizes are border-box: reset once for the whole snippet
  const reset = `[data-figma-id], [data-figma-id]::before, [data-figma-id]::after {\n  box-sizing: border-box;\n}`;
  return { html, css: [reset, ...rules].join("\n\n"), notes: [...new Set(notes)], inlinedSvgs: svgs };
}

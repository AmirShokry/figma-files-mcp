import { typeStyleToCss, CssDecls } from "./css.js";
import { toCssColor, visiblePaints } from "./util.js";

export interface TextRun { text: string; start: number; end: number; styleId: number; style: any; css: CssDecls; diffCss: CssDecls; hyperlink?: any }

/** Split a TEXT node into style runs using characterStyleOverrides + styleOverrideTable. */
export function textRuns(n: any): TextRun[] {
  const chars: string = n.characters ?? "";
  const ov: number[] = n.characterStyleOverrides ?? [];
  const table: Record<string, any> = n.styleOverrideTable ?? {};
  const base = n.style ?? {};
  const baseCss = runCss(base, n.fills);
  // characterStyleOverrides indexes UTF-16 code units, like JS strings.
  const runs: TextRun[] = [];
  let start = 0;
  const idAt = (i: number) => (i < ov.length ? ov[i] ?? 0 : 0);
  for (let i = 1; i <= chars.length; i++) {
    if (i === chars.length || idAt(i) !== idAt(start)) {
      const id = idAt(start);
      const over = id ? table[String(id)] ?? {} : {};
      const style = { ...base, ...over };
      const css = runCss(style, over.fills ?? n.fills);
      const diffCss: CssDecls = {};
      for (const [k, v] of Object.entries(css)) if (baseCss[k] !== v) diffCss[k] = v;
      runs.push({ text: chars.slice(start, i), start, end: i, styleId: id, style: over, css, diffCss, hyperlink: style.hyperlink });
      start = i;
    }
  }
  return runs;
}

function runCss(style: any, fills: any[] | undefined): CssDecls {
  const css = typeStyleToCss(style);
  const f = visiblePaints(style.fills ?? fills);
  if (f.length === 1 && f[0].type === "SOLID") css.color = toCssColor(f[0].color, f[0].opacity ?? 1);
  return css;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Rich-text HTML: paragraphs, lists (from lineTypes / lineIndentations), spans for overrides, links. */
export function textToHtml(n: any): string {
  const runs = textRuns(n);
  const lineTypes: string[] = n.lineTypes ?? [];
  const indents: number[] = n.lineIndentations ?? [];
  // Build per-line HTML
  const lines: string[] = [""];
  for (const r of runs) {
    const parts = r.text.split("\n");
    parts.forEach((p, i) => {
      if (i > 0) lines.push("");
      if (!p) return;
      let html = esc(p);
      const style = Object.entries(r.diffCss).map(([k, v]) => `${k}: ${v}`).join("; ");
      if (style) html = `<span style="${style}">${html}</span>`;
      if (r.hyperlink?.type === "URL") html = `<a href="${esc(r.hyperlink.url)}">${html}</a>`;
      else if (r.hyperlink?.type === "NODE") html = `<a href="#${esc(r.hyperlink.nodeID)}" data-figma-node="${esc(r.hyperlink.nodeID)}">${html}</a>`;
      lines[lines.length - 1] += html;
    });
  }
  if (!lineTypes.some((t) => t && t !== "NONE")) return lines.map((l) => l || "<br>").join("<br>\n").replace(/<br><br>\n/g, "<br>\n");
  // lists
  let out = "", open: string | null = null;
  lines.forEach((l, i) => {
    const t = lineTypes[i] ?? "NONE";
    const tag = t === "ORDERED" ? "ol" : t === "UNORDERED" ? "ul" : null;
    if (tag !== open) { if (open) out += `</${open}>\n`; if (tag) out += `<${tag}>\n`; open = tag; }
    const ind = indents[i] ? ` style="margin-left: ${indents[i] * 24}px"` : "";
    out += tag ? `  <li${ind}>${l}</li>\n` : `${l || "<br>"}\n`;
  });
  if (open) out += `</${open}>\n`;
  return out.trim();
}

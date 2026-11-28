# Using figma-files-mcp (guide for AI agents)

You have read-only access to Figma designs through the `figma_*` tools. Nothing can modify a Figma file.
Use the tools to implement UI that matches the design exactly. Don't guess values the tools can give you.

## The one rule: protect the Tier 1 quota

Figma rate-limits the REST API per token owner, per plan:

| Tier | Endpoints | View / Collab seat | Dev / Full seat |
|---|---|---|---|
| **1** | whole file, file nodes, **image renders** | **up to 20 per month** (6 on Starter files; can be lower under load) | 10–20 / min |
| 2 | image fills, comments, variables, dev resources | 5 / min | 25–100 / min |
| 3 | file metadata, styles/components metadata | 10 / min | 50–150 / min |

How this server spends quota:

* **The first call on a file** downloads the whole document once (1 Tier 1 call) and caches it on disk, keyed by file version. Later sessions reuse the cache.
* **Every other tool runs locally on that cache at zero cost:** overview, search, node, css, code, text, svg, styles, tokens, fonts, colors, components, component states, prototype flows, interactions.
* Freshness is checked with Tier 3 `/meta` at most every 10 minutes. The file is re-downloaded only when Figma reports a new version.
* Network tools beyond the cache:
  * `figma_export_images`: **Tier 1, one call per invocation.** Batch all node ids into one call. Results are cached per version, so repeats are free.
  * `figma_get_image_fills`: Tier 2, once per file version.
  * `figma_get_variables` / `figma_get_design_tokens`: Tier 2, once per version. The REST variables API is Enterprise-only; a "not available" result is cached too.
  * `figma_get_comments`, `figma_get_dev_resources`: Tier 2, once per version.

Never retry in a loop. A 429 error includes `Retry-After`. If that is hours or days, tell the user and keep working from cached data. `figma_rate_limit_status` shows calls made in the last minute, hour and 30 days (persisted across sessions), the last 429, and which files are cached.

Use `freshness: "force"` only when the user says the design just changed.

## Recommended workflow

1. `figma_get_file_overview({ file })`: pages, top-level frames (screens) with sizes, prototype starting points. `file` can be the URL the user pasted. If the URL has `?node-id=`, node tools use it when `nodeId` is omitted.
2. Locate: `figma_search_nodes({ file, query: "Header", types: ["FRAME","INSTANCE"] })` or `text: "Sign in"`.
3. Understand the structure: `figma_get_node({ file, nodeId, depth: 3 })`. This is compact JSON with computed CSS per layer and notes. Past the depth limit, children come back as `{id, name, type}` stubs; drill down by calling it again on a child id. Use `format: "raw"` when you need Figma's exact property values.
4. Build: `figma_get_code({ file, nodeId })` returns HTML + CSS for a screen or component. Every element carries `data-figma-id`, interactions appear as `data-on-*`, and icons are inlined as SVG. Treat it as a pixel-accurate reference and translate it to the project's framework and conventions.
5. Tokens: `figma_get_design_tokens` (json or `format: "css"` for `:root` variables), `figma_get_styles`, `figma_get_fonts` (Google Fonts URLs), `figma_get_colors`.
6. States: `figma_get_component_states({ nodeId })` on a component set, a variant, or an instance. It returns per-state CSS diffs mapped to `:hover`, `:active`, `:focus-visible`, `:disabled`, `[aria-*]`, plus transition durations and easing from interactive components. It works with real variants (`State=Hover`) and with older naming conventions (`Button – HOVER`).
7. Behaviour: `figma_get_prototype_flows` gives flows, reachable screens, and every interaction: trigger → action → destination, with transition type, duration and CSS easing (springs are converted to CSS `linear()`). `figma_get_interactions` covers a single subtree.
8. Assets:
   * Icons and vectors: `figma_get_svg` (free, built from Figma's own vector geometry; `saveTo` writes a file).
   * Photos and bitmaps: `figma_get_image_fills` downloads the originals. After that, CSS and code output reference the local files.
   * Pixel-exact renders (screens for visual comparison, text-outlined SVG): `figma_export_images`, batched, Tier 1.

## Fidelity notes

* Results include a `notes` array wherever CSS can't express a Figma feature 1:1: diamond/rotated gradients, corner smoothing, noise/texture effects, progressive blur, image filters, masks, negative gaps, paragraph spacing, multiple stacked strokes. Tell the user about these. Don't silently approximate.
* Fonts: the design names exact families and weights (`figma_get_fonts`). Load the same fonts, or the text will not match.
* Hidden layers (`visible: false`) are omitted from code and SVG. Search returns them only with `includeHidden: true`.
* Instances of remote library components are fully present in the file JSON. Their main components are not, so variant/state analysis needs the library file itself.
* Variables: without Enterprise, you get every variable binding with the resolved value Figma used (`boundVariables`) and the frames that switch modes (`explicitModeOverrides`, e.g. light/dark). You don't get variable names.

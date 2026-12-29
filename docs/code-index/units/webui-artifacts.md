# Unit: WebUI interactive artifacts

Files: packages/webui/src/artifacts/ArtifactView.tsx, packages/webui/src/artifacts/ChartRenderer.tsx, packages/webui/src/artifacts/ReactRenderer.tsx, packages/webui/src/artifacts/ImageRenderer.tsx, packages/webui/src/artifacts/downloads.ts, packages/webui/src/artifacts/registry.ts, packages/webui/src/artifacts/projection.ts, packages/webui/src/artifacts/sandbox.ts, packages/webui/src/artifacts/artifacts.css, packages/webui/test/artifacts.test.mjs, packages/webui/test/artifactChart.e2e.mjs
Secondary files: packages/webui/src/components/ChatTimeline.tsx, packages/webui/src/index.css

## Purpose

Renders published content outside technical disclosure, using one common host and independently lazy-loaded modules. Canonical decisions: [interactive artifacts](../threads/webui-artifacts.md).

## Symbols and ownership

- `buildArtifactGroups`: bounded structured-result traversal, exact Session receipt filtering, ID/revision deduplication and input-bounded reply spans. It never parses stdout for receipts; it reuses the shared Markdown lexer only to suppress exact inline-reference duplicates. Main timelines own one host per revision; nested Activity does not duplicate it.
- `ArtifactView`, `RenderBoundary`: near-viewport authenticated fetch, receipt identity validation, download/expand header for interactive widgets, borderless image figures, renderer failure isolation, native-dialog expansion without reparenting content.
- `artifactRenderers`: lazy module registry. Unsupported types stay visible with source download.
- `ChartRenderer`: closed schema validation, Vega-Lite compile + interpreted Vega runtime, rejecting loader, responsive SVG, host trailing-mean/recent/layer controls, read-only metrics. The observed pane width includes axes, padding and legend. Narrow panes default to a bottom legend. Twenty categorical defaults follow light/dark mode, and the first eight also differ in lightness for red-green color blindness; explicit chart scales and legend orientations take precedence. Named layers receive default colors before visibility filtering, and hidden layers keep their swatches. Dense axes skip overlapping labels without filtering marks. Chart titles wrap above the SVG.
- `fitLegends`: Vega clips legends that overrun a `fit-x` chart, so the renderer measures each layout before showing it and lays the chart out again when a legend is clipped or its labels are shortened. A legend without an authored side moves below the plot in as many columns as fit; one pinned beside or inside the plot keeps its place and the SVG grows. The plot keeps its height. Symbol legends stop at 200 entries, and Vega's last entry then counts the rest.
- `stabilizeSeries`: with `controls.recent`, nominal color, shape, size and opacity channels get an explicit domain from the full snapshot in Vega's sort order, so toggling Latest changes neither colors nor shapes. Legend `values` list only series in the visible rows and layers. Vega-Lite merges legends with equal domains, so channels on one field share a domain, and a repeated value keeps different fields with the same categories apart. Authored domains are untouched. Ordinal fields keep the domain of the visible rows.
- `ImageRenderer`, `artifactResourceUrl`, `downloadImageArtifact`: scoped raster resources, existing full-screen image viewer and original-byte download.
- `ReactRenderer`: explicit start, ready/error state, Stop/Reset, source/channel validation, theme relay and browser-background teardown.
- `sandboxDocument`: nested opaque-origin frame documents. The trusted outer CSP limits inner navigation; the inner CSP limits execution/resources. No host capability bridge. The frames' own text (the inner frame's title, the fallback error) comes from the WebUI catalog and is written into the documents when a preview starts.

## Integration and verification

The API path is deployment-relative and carries no credentials in URLs. Loaded revisions preserve identity when streamed final text arrives. Native dialog top-layer placement avoids workbench clipping and supplies inert/focus behavior. The browser fixture exercises the real ChatTimeline in all modes with synthetic skill examples and hostile sandbox probes. CSS is loaded by the canonical stylesheet so existing standalone timeline fixtures need no asset-loader changes.

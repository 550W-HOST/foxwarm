# Unit: WebUI file viewer

Files: packages/webui/src/components/FileViewerDialog.tsx, packages/webui/src/components/CodeLinkMenu.tsx, packages/webui/src/nodeFiles.ts, packages/webui/src/i18n/en/fileViewer.ts, packages/webui/src/i18n/zh-CN/fileViewer.ts, packages/webui/test/chatFileViewer.e2e.mjs, packages/webui/test/mainHostFileViewer.e2e.mjs
Secondary files: packages/webui/src/components/CodeFileLink.tsx, packages/webui/src/components/AssistantMarkdown.tsx, packages/webui/src/components/SimpleCodeEditor.tsx, packages/webui/src/components/ImagePreviewDialog.tsx, packages/webui/src/components/ReplyFileGrid.tsx, packages/webui/src/components/SessionDebugModal.tsx, packages/webui/src/components/SystemAgentLayers.tsx, packages/webui/src/components/ToolTimelineItems.tsx, packages/webui/src/components/ChatTimeline.tsx, packages/webui/src/components/SystemTimers.tsx, packages/webui/src/components/SystemWebhooks.tsx, packages/webui/demo/src/mock.ts, dotnet/Foxwarm/Code/CodeWorkbench.Routes.cs

## Purpose

One modal viewer for files and text the WebUI shows in place ([D-webui-file-viewer](#d-webui-file-viewer)), and the menu a file link opens ([D-webui-file-link-menu](./webui-tool-timeline.md#d-webui-file-link-menu)). The viewer reads files over existing authenticated routes; it adds no configuration.

## Symbols

- `FileViewerDialog` (`FileViewerDialog.tsx`) — the viewer. `content` is either text the caller holds (`{ kind: 'text', text, language?: 'json' | 'markdown', loading? }`) or a same-origin file (`{ kind: 'file', url, size?, mimeType?, imageUrl? }`). Optional `onRefresh`, `status`, `snapshotVersion`, `onDownload` with its pending/error state, `openHref` (raw new-tab view), `subtitle` (the path) and `returnFocus`.
- `TEXT_PREVIEW_BYTES` (1 MiB), `formatFileSize`, `fileImageMime` — the text limit, the size label shared with reply-file tiles, and the raster type the image viewer takes a file as.
- `useCodeLinkMenu(onOpenCodeFile)` (`CodeLinkMenu.tsx`) — returns the `activate(anchor, keyboard)` callback a Code link calls and the element that renders the menu and the viewer it opens; `activate` is undefined without an app Code handler. `NodeFileViewer` is the viewer for a Node file with its download action.
- `nodeFileUrl`, `statNodeFile`, `downloadNodeFile`, `nativeFilePath`, `fileBaseName` (`nodeFiles.ts`) — Code-route URLs for a `{ nodeId, path }` (slash form, `/C:/dir` on Windows), the file/directory/unknown stat, the download, and the platform form of a path for Copy path.

## Behavior

- **Kinds.** A raster image (`image/png|jpeg|gif|webp` by MIME type, or by extension when the type is unknown or `application/octet-stream`) goes straight to `ImagePreviewDialog` (zoom, keyboard, download; a single image, outside the Session gallery). Otherwise the viewer reads at most `TEXT_PREVIEW_BYTES` from the stream and cancels the rest. A NUL byte in the first 8 KiB or invalid UTF-8 makes the file unsupported: a file icon, name, size, "can't be previewed" and the Download button (and the raw new-tab link where there is one). Text is shown in read-only Monaco (`SimpleCodeEditor`) with line numbers, Find and a language from the file name. `.md`/`.markdown`/`.mdx` (or `text/markdown`) opens Rendered (the assistant `MarkdownContent` and `MessageMarkdownSurface` from `AssistantMarkdown.tsx`, as in Chat replies, without file links or artifacts) with a Source switch. `.json` (or `application/json`) is pretty-printed when the whole file was read and parses; in-memory JSON is shown as given, folded to level 2.
- **Large text.** Past the limit the viewer shows the beginning and a notice with the shown and total size (from the caller, `Content-Length` or the read) and a Download link. There is no size option.
- **Errors.** 404 reads "File unavailable", 413 (Code's 50 MiB read limit) "too large to preview"; other failures show the server's error text or a generic message, with the Download button when the caller has one.
- **Header.** Title (file name) and optional path; Markdown view switch; a Wrap toggle for the editor views (on by default, per dialog); Refresh when given; Copy (the shown text); the raw new-tab link and Download for files; Close. Icon buttons carry tooltips and labels.
- **Dialog.** Body portal over an overlay, `role="dialog"` with `aria-modal`, Escape closes (captured before Monaco), Tab stays inside, keystrokes don't reach Chat. Focus starts on Close, then the editor; on close it returns to the opener, or to `returnFocus` (the file link) when the opener was a menu item that no longer exists.
- **Callers.** File-link View and the viewer's Download (`NodeFileViewer`); sent files (`ReplyFileGrid`: a non-image tile's main action is View, every tile has its own Download button, images keep the gallery image viewer); System › Agents › Prompt › framework prompt (Markdown, with the model notice as `status`); Chat › Advanced › Debug info (JSON with Refresh, loading, partial/error status and Copy); and the JSON views of replies, tool cards and Timer/Webhook script runs.

## File access

- Node files use Code's administrator routes: `GET /api/vscode-web/fs/stat?nodeId&path` (VS Code `FileStat`: `type` bit 1 file, bit 2 directory, `size`) and `GET /api/vscode-web/fs/read-file?nodeId&path`, cookie-authenticated like Code itself. `statNodeFile` reads a missing type, a failed request or `{}` as unknown.
- `read-file?inline=1` is the raw new-tab view (`CodeWorkbench.RawView`): `Content-Type` by extension from a fixed list (PDF, HTML, SVG and raster images, audio/video, JSON), otherwise `text/plain; charset=utf-8` when the first 8 KiB has no NUL and `application/octet-stream` with attachment disposition when it has. It sends `nosniff`, `Cache-Control: no-store`, an inline disposition with the file name and, for everything but PDF (Chrome's viewer refuses a sandboxed document), `Content-Security-Policy: sandbox allow-scripts allow-popups allow-modals`: an HTML or SVG file runs as an opaque origin and can't use the WebUI's credentials. Without `inline` the route is unchanged (`application/octet-stream`).
- Download: on the Main server the existing signed path download (`/api/download/sign`, any size, streamed); on other Nodes a native same-origin download of `read-file` with the file name.
- Sent files read their unsigned `/download?path` URL like their thumbnails; images keep the raster preview URL.
- Authorization is unchanged: the stat, read and sign routes are administrator-only, and scoped WebUI identities neither get the Code handler that enables file links nor can read these routes. A scoped identity's sent-file View fails like its download.
- The static demo answers `stat` from its recorded downloads (`path:` binaries) and `read-file` from the same binaries, else 404.

## Tests

- `chatFileViewer.e2e.mjs` (Chat fixture, plain-text editor fallback): menu items for a file and a directory, Copy path, Open in Code with the line range, raw new-tab URL, Download, untouched Ctrl-click, keyboard opening; View for text (wrap toggle), Markdown both views, JSON, an image, an unsupported file and a large file; tool-card path links with the same menu that leave the card expanded; sent-file View and Download; System › Agents framework prompt and Debug info (Refresh, Copy).
- `mainHostFileViewer.e2e.mjs` (real Main): a scripted turn's `read` and `send_file` and a reply with file links; Monaco line numbers, rendered Markdown, pretty JSON, the image viewer, the unsupported fallback, the sent file and Debug info, light and dark, and the raw view's type, disposition and sandbox. `FOXWARM_FILE_VIEWER_SHOTS=<dir>` writes screenshots.
- `CodeRoutesTests.Inline_read_serves_a_sandboxed_document_typed_by_extension` covers the route.

## Design decisions

### D-webui-file-viewer

**User decision (2026-12-10).** One shared viewer implementation, a modal dialog, used by file-link View, sent files, System › Agents' prompt view and Debug info. It supports text and images; other types fall back to a download button. Text has line numbers and a wrap toggle, Markdown Rendered and Source, JSON pretty-printed; images reuse `ImagePreviewDialog` rather than a second image viewer; very large text shows its beginning with the download. The earlier JSON inspector dialog is replaced by this viewer for all its callers, keeping their Copy, Refresh, loading and status rows and level-2 JSON folding.

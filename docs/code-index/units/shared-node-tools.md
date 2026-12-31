# Unit: shared-node-tools

Files: packages/shared/src/nodeIdentity.ts, packages/shared/src/unifiedEdit.ts, packages/shared/src/unifiedEdit.test.ts, packages/shared/src/fileOperations.ts, packages/shared/src/fileToolCore.ts, packages/shared/src/fileToolCore.test.ts, packages/shared/src/rasterImageMime.ts, packages/shared/src/audioClip.ts, packages/shared/src/audioClip.test.ts, packages/shared/src/audio-fixtures/, packages/shared/src/nodeTools.ts, packages/shared/src/agentPathVariables.ts, packages/shared/src/resolvedPathMetadata.ts, packages/shared/src/nodeCapabilities.ts, packages/shared/src/nodeFileTransfer.ts, packages/shared/src/nodeFileTransfer.test.ts, packages/shared/src/execCwd.ts, packages/shared/src/index.ts, packages/shared/src/tokenCount.ts, packages/shared/src/toolResponseFormatting.ts, packages/shared/src/toolResponseFormatting.test.ts, packages/shared/src/toolResponseFormatting.fixtures.json, packages/shared/src/toolResponseYaml.ts, packages/shared/src/foxwarmMarkup.ts, packages/shared/src/webuiToolRendering.ts
Secondary files: packages/shared/src/outputTruncation.ts

Trusted foreground exec signals enter the shared wait and launch fence, not process termination. Interruption uses the existing background-registration and completion path under [Stop and Run queued](../threads/message-processing-pipeline.md#d-pipeline-control-commands).

## Purpose

Provides shared file system tools, shell execution and utility functions used by node-side agents. These tools enable reading/writing/editing files, executing commands with background process support, and formatting tool responses.

## Key Exports

- `isCoreNodeId`, `splitProviderNodeId`, `MAX_CORE_NODE_ID_LENGTH` — pure bounded native/qualified Node identity grammar shared by Core, WebUI and Code URI consumers. Native leading underscores/hyphens retain their existing contract; adapter-local identities keep their protocol-specific alphanumeric start.

- `nodeTools` — aggregated object of all node tool functions (read, write, edit, apply_patch, exec, get_default_cwd)
- `read`, `write`, `edit`, `apply_patch`, `exec`, `get_default_cwd` — file and shell tool functions
- `readFileToolPath`, `writeFileToolPath`, `applyPatchOperations`, `readDirectoryListing`, `findWriteParentIssue`, `formatWriteParentIssueMessage` — shared file read/write/patch core used by Main and Node wrappers
- `detectRasterImageMimeType`, `RASTER_IMAGE_HEADER_BYTES`, `RasterImageMimeType` — pure raster-signature recognition shared by file reads and provider image acceptance; recognition does not decode or validate an image
- `parseUnifiedEdit`, `applyTextEdits`, `unifiedEditParameters`, `projectUnifiedEditTools` — shared edit forms, literal original-source matching, schema and model-catalog projection
- `applyExactReplacement` — retained single-match helper for memory tools and legacy-peer fixtures
- `requireToolFilePath` — shared required-path validation called by Main and Node read/edit wrappers before path resolution
- `FileOperations`, `nativeFileOperations`, `readWholeFile`, `fileOperationPathExists` — low-level target-local stat/ranged-read/list/write/mkdir/remove contract, native implementation, and composition helpers
- `NodeToolContext.resolveFilePath` / async-capable `dirnameFilePath` — optional target-namespace path seam used by primitive Node providers so Core can compose canonical file tools while the provider owns its namespace parent relation
- `NodeToolContext.externalOwner` / `externalExecManager` — disjoint authenticated CLI execution context, never an Agent fallback or fabricated Session. Its pre-reserved real ID, completion capability, cwd and foreground/background callbacks keep output in the external Node namespace.
- `CLI_NODE_CAPABILITIES` — tool schema definitions for all node tools (used for LLM tool registration)
- `resolveNodePath`, `resolveNodeAgentDir`, `getNodeAgentDir`, `resolveNodeTransferPath` — path resolution utilities
- `readNodeTransferFile`, `writeNodeTransferFile` — base64 file transfer helpers
- `detectTransferMimeType` — MIME type detection for file transfers
- `resolveExecCwd`, `validateResolvedExecCwd`, `resolveValidatedExecCwd` — exec working directory resolution and validation
- `estimateTokenCount` — lightweight token count estimator
- `formatStructuredValue`, `formatToolResponsePayload` — the text of a tool result as models and the WebUI full-result view see it; [D-tool-result-text](#d-tool-result-text)
- `formatToolArguments`, `formatToolArgumentValue` — display text of tool-call arguments, expanded or one-line; [D-tool-call-argument-text](#d-tool-call-argument-text)
- `formatCompactObjectPreview` — WebUI previews of compact result values (unwraps any single-key object)
- `dumpToolYaml`, `containsMultilineString` — the YAML emitter behind both formatters (`toolResponseYaml.ts`)
- `formatToolScriptExecutionResponse` — literal print/return sections and block-YAML metadata at the exact outer execution presentation boundary; a returned `content` that `output` already repeats or shortens is shown once; [canonical contract](../threads/tool-dispatch-node-execution.md#d-dispatch-toolscript-execution-projection)
- `escapeFoxwarmAttributeValue`, `escapeFoxwarmTextContent`, `formatFoxwarmAttributes`, `formatFoxwarmAttachmentTag`, `buildFoxwarmAttachmentText` — browser/server parity helpers for safe ordered Foxwarm metadata attributes, explicitly structured nested text, and attachment descriptors
- Shared patch parsing, line-count, and per-operation summary helpers are re-exported from the package index.
- `truncateOutputForDisplay` — line-aware excerpt helper used by tool-output guard and persistent exec output formatting
- `parseSessionLinkText`, `shouldUseStreamingToolPlaceholder` — small pure helpers used by WebUI tool/text renderers and covered by shared Node tests
- Foxwarm markup helpers normalize controls and escape XML delimiters once in
  the shared package. Attribute escaping flattens whitespace, while the opt-in
  nested-text helper preserves line boundaries. Root channel descriptors and
  prompt wrappers consume the built shared module, while WebUI optimistic
  previews consume the same source implementation. The attachment grammar
  itself is canonical in [D-channel-file-descriptor](./dotnet-external-channels.md#d-channel-file-descriptor).

## Function Index

| Function | Lines (approx) | Description |
|----------|----------------|-------------|
| `nativeFileOperations` (fileOperations) | complete file | Native stat, offset/count read, directory metadata, whole-write, mkdir, and remove implementation |
| `readWholeFile(operations, filePath)` (fileOperations) | helper | Repeats bounded 64 KiB ranged reads until EOF; an optional total byte bound reads at most one extra byte to detect source growth |
| `requireToolFilePath(filePath, toolName)` (fileToolCore) | required-path validation | Rejects missing or blank read/edit paths before wrapper path resolution without trimming valid paths |
| `normalizeOptionalLineBound(value)` (fileToolCore) | ~35 | Treats omitted/null/non-finite/0 line bounds as absent |
| `readDirectoryListing(fullPath, displayPath, startLine, endLine)` (fileToolCore) | ~65 | Reads and paginates a directory listing |
| `detectRasterImageMimeType(buffer)` (rasterImageMime) | pure signature recognition | Recognizes PNG, JPEG, WebP, GIF and BMP bytes from at most 12 header bytes |
| `ExactLineScanner` / `scanFileLineRange(...)` (fileToolCore) | shared scanner | Scans byte-level LF/CRLF/bare-CR boundaries and records selected terminators, counts, endings, and EOF metadata |
| `readFileToolPath(fullPath, displayPath, startLine, endLine)` (fileToolCore) | canonical read | Reads file/directory/image; formats exact line selections, metadata footers, and bounded large-file output |
| `findWriteParentIssue(fullPath)` (fileToolCore) | ~158 | Returns the first missing/non-directory parent for write targets, following symlinked directories |
| `formatWriteParentIssueMessage(issue, retryHint)` (fileToolCore) | ~181 | Formats write parent errors consistently for master/node callers |
| `formatWriteContentRefRetryHint(filePath, contentRef, createDirs)` (fileToolCore) | ~26 | Formats an executable, JSON-escaped cached-content retry call for write failures |
| `writeFileToolPath(fullPath, content, options)` (fileToolCore) | ~205 | Attempts the real filesystem write first, then enriches parent-path failures with diagnostics |
| `resolveToolPath(filePath, ctx)` | ~27 | Resolves a node tool file path using session context |
| `read(args, ctx)` | ~107 | Tool: reads a file or directory |
| `write(args, ctx)` | ~112 | Tool: writes content to a file; requires existing parent dirs unless `createDirs=true` |
| `edit(args, ctx)` | file tools | One model tool for exact single/batch/replaceAll replacements or patches |
| `applyPatchOperations(input, resolveOperationPath, fileOperations, dirname)` (fileToolCore) | shared executor | Applies add/update/delete operations sequentially with partial-success summaries and an optional asynchronous target-owned parent |
| `apply_patch(args, ctx)` | file tools | Retained CLI wire handler for older Main; executes existing patch core |
| `exec(args, ctx)` | ~160 | Tool: executes shell commands with timeout and background support |
| `get_default_cwd(args, ctx)` | ~230 | Tool: returns the default working directory |
| `buildNodeTransferFilePayload` / `buildNodeTransferWriteResult` | nodeFileTransfer | Shared binary metadata and established SHA256 receipt construction |
| `readPrimitiveTransferFile` / `writePrimitiveTransferFile` | nodeFileTransfer | Bounded binary reads and create/overwrite plus append transfer composition over target-owned operations |
| `expandHomePath(filePath)` (nodeFileTransfer) | ~20 | Expands ~ to home directory |
| `resolveNodeAgentDir(agentName, env, nodeRuntimeRoot)` | helper | Resolves agent storage against the immutable node-process startup root |
| `getNodeAgentDir(agentName)` | ~25 | Resolves the agent working directory |
| `resolveNodePath(filePath, agentName, sessionCwd)` | ~32 | Resolves relative/absolute file paths for an agent |
| `resolveNodeTransferPath(filePath, agentName, restrictToAgentDir)` | ~38 | Resolves transfer path with optional traversal guard |
| `detectTransferMimeType(filePath)` | ~45 | Detects MIME type and image flag from extension |
| `readNodeTransferFile(filePath, agentName, restrictToAgentDir)` | ~50 | Reads a file and returns base64 transfer payload |
| `writeNodeTransferFile(filePath, agentName, dataBase64, overwrite, restrictToAgentDir)` | ~60 | Writes a base64-encoded file to disk through a temporary path and atomic rename |
| `expandHomePath(filePath)` (execCwd) | ~22 | Expands ~ to home directory |
| `resolveExecCwd(options)` | ~28 | Resolves exec cwd from explicit/session/default sources |
| `buildInvalidExecCwdMessage(resolved, reason, nodeId)` | ~44 | Builds a concise invalid-cwd message with reason, source, raw cwd, and resolved cwd |
| `validateResolvedExecCwd(resolved, nodeId)` | ~49 | Validates that resolved cwd exists and is accessible |
| `resolveValidatedExecCwd(options)` | ~73 | Resolves and validates exec cwd in one call |
| `estimateTokenCount(text)` | ~1 | Estimates token count using codepoint heuristics |
| `formatStructuredValue(value)` | `toolResponseFormatting.ts` | String as is, number/boolean as text, mapping or sequence as readable-layout YAML |
| `formatToolResponsePayload(response)` | `toolResponseFormatting.ts` | Unwraps a sole `output` key, then `formatStructuredValue` |
| `dumpToolYaml(value, layout)` | `toolResponseYaml.ts` | js-yaml 4.1.1 dumper subset with the `readable`, `arguments` or `argumentsLine` layout or a js-yaml `flowLevel` |
| `formatToolArguments(args, { singleLine })` / `formatToolArgumentValue(value, { singleLine })` | `toolResponseFormatting.ts` | Tool-call argument text: sole-argument unwrap, then the `arguments` or `argumentsLine` layout; one value as raw string or YAML flow |
| `formatToolScriptExecutionResponse(response)` | `toolResponseFormatting.ts` | Formats cleaned outer execution results while preserving native values and guard-summary locators |
| `formatCompactObjectPreview(response)` | ~42 | Formats compact preview of single-key result objects |
| `parseSessionLinkText(text)` | (webuiToolRendering.ts) | Parses legacy session references plus recognized Session reference fields in XML attributes and JSON/YAML-shaped text into link/text segments |
| `shouldUseStreamingToolPlaceholder(options)` | (webuiToolRendering.ts) | Detects synthetic streaming tool calls whose args should not be parsed yet |

## Dependencies

- `./applyPatch` — pure parser/matcher and summaries consumed by the filesystem patch executor
- `./fileToolCore` — shared read/write/patch core also used directly by Main file and memory wrappers
- `./fileOperations` — injected low-level target-local file primitives; production root and CLI Node callers use the native implementation
- `./nodeFileTransfer` — `detectTransferMimeType`, `getNodeAgentDir`, `resolveNodePath`
- `./persistentExec` — `PersistentExecManager`, timeout constants, exec types

- `packages/shared/src/agentPathVariables.ts` expands only exact leading `$fw_agentdir`/`$fw_tmp` with the actual native Agent root; primitive/external contexts reject leading tokens without a root. `packages/shared/src/resolvedPathMetadata.ts` carries only first-party CLI successful file paths to the dispatch extractor. Canonical contract: [D-dispatch-native-agent-paths-and-code-targets](../threads/tool-dispatch-node-execution.md#d-dispatch-native-agent-paths-and-code-targets).

## Behavior

- Main and Node call the same `fileToolCore.applyPatchOperations` directly after environment-specific path/authority handling, preserving provider-owned asynchronous parents and sequential partial effects. Package ownership is canonical in [D-shared-package-boundary](../modules/shared-utilities.md#d-shared-package-boundary).

- `NodeToolContext.programmatic` selects script-only read/exec data before producer work. Exact fields, byte budget, native shapes and capability gaps are canonical in [D-dispatch-programmatic-tool-data](../threads/tool-dispatch-node-execution.md#d-dispatch-programmatic-tool-data).

- Native/CLI file operations resolve paths relative to session cwd or agent directory, with home path expansion. Primitive providers instead inject exact target-namespace path/parent resolvers; URI, Windows, or custom paths are not translated through Main's agent filesystem. Node agent storage and exec capture roots are resolved against one immutable absolute node-process startup root, so later session-cwd changes cannot relocate `.temp/exec` or `running-exec.json` into a project checkout. The core composes only the injected `FileOperations` primitives, so stat, ranged bytes, directory metadata, images, edit, and patch remain above one target-local backend. Large non-image reads preserve `startLine`/`endLine` through bounded ranged reads; canonical details: [D-bounded-file-read-excerpts](#d-bounded-file-read-excerpts).
- Text-file reads use a byte-level boundary scanner that treats LF, CRLF, and bare CR as line terminators; other Unicode separator characters remain content. A terminator closes one physical line and does not create a virtual final empty line, so an empty file has zero lines, `a\n` has one, and `\n\n` has two empty lines. Selected retained text preserves the recognized terminator sequence instead of split/join normalization; ordinary text keeps its existing UTF-8 decoding behavior. Ordinary reads always append a `---` footer with exact physical line count and whole-file `File size: N bytes.` metadata. A selected final nonterminated line receives one tool-owned LF before the footer plus `File has no trailing newline.`; otherwise the selected line's original LF, CRLF, or bare CR directly precedes the footer. Empty selections preserve their terminators and are described in the footer, while zero-line/reversed ranges return an explicit tool-authored notice. Oversized explicit ranges preserve bounded 64 KiB streaming and report total lines only when the required scan reaches EOF.
- `exec` spawns shell commands via `PersistentExecManager`; commands exceeding timeout continue in background and fire a system event pointing to captured command/pipeline output in the log file. Their immediate timeout footer shares the bounded live-tree and outstanding-process reminder contract from [D-persistent-exec-background-timeout-footer-tree](./shared-persistent-exec.md#d-persistent-exec-background-timeout-footer-tree). The node capability guidance tells models not to add `head`/`tail` merely for context control because pipeline filtering changes captured output; canonical capture details: [D-persistent-exec-bounded-log-excerpts](./shared-persistent-exec.md#d-persistent-exec-bounded-log-excerpts).
- CLI Node installs one process-wide completion dispatcher, while direct library tests may inject a session dispatcher. `NodeToolContext.onExecStarted` fires only after persistent process creation succeeds, allowing the client to classify definite pre-start errors without exposing process state to Main. When an exec crosses its foreground timeout, `registerBackgroundExec` runs before completion notification is armed and before the ordinary tool response; foreground completion and pre-start failure never call it. Every unexpired remote background completion carries the persisted Master-assigned exec ID/capability and deterministic event ID; a missing dispatcher or rejected delivery throws so reconciliation keeps the entry. The shared 24-hour background tracking TTL removes older records before notification, without a new wire message. Canonical wire/authorization contract: [D-node-thread-remote-exec-completion](../threads/node-communication.md#d-node-thread-remote-exec-completion).
- `initializeNodeToolExecRecovery()` discovers persisted per-agent exec registries at authenticated node startup and initializes their managers, including already-finished entries; recovery does not wait for a later tool call.
- Node-side `exec` shares master-side timeout resolution: finite values above 60 seconds clamp to 60 and emit the requested/effective warning in the immediate foreground or background-switch result; invalid and below-minimum values still reject.
- `read` and `edit` reject missing or blank `filePath` values before path resolution with `read requires filePath.` or `edit requires filePath.`; valid paths retain the existing resolution and operation behavior.
- Current `edit` uses `unifiedEdit` literal replacement semantics described below.
- File existence checks treat only canonical `ENOENT` as missing; permission, protocol, malformed-provider, and other stat failures propagate so patch Add cannot overwrite an existing target after an indeterminate lookup.
- `write` refuses to overwrite unless explicitly told, and requires parent directories to already exist unless `createDirs=true` is passed. The native backend retains `w`/`wx` behavior, so symlinked parent directories work naturally; friendly parent errors are generated only after write failure.
- Shared cached-write retry formatting emits the executable `write({ ... })` call for the failing path, states that the scoped ref may use another independently authorized `filePath`, explicitly prohibits including `content` alongside `contentRef`, and directs intentional replacements to omit `contentRef` and submit only the new content plus the desired path and required flags; the canonical guidance contract is [D-tools-write-contentref-retry-guidance](./tools-local-io.md#d-tools-write-contentref-retry-guidance).

## Design Decisions

### D-tool-result-text

**User decisions (2026-11-19).** A tool result reaches the model and the WebUI full-result view as the same text, and no multi-line string in it appears as an escaped one-line scalar.

- `formatToolResponsePayload` unwraps a sole `output` key; a string stays raw, a number or boolean is its JavaScript text, `null` is empty.
- A mapping or sequence is YAML in the `readable` layout: one line per top-level entry. A top-level entry whose value is a non-empty array, and a top-level array, become block sequences with one item per line. An entry or item containing a multi-line string anywhere is block all the way down, with literal (`|`) scalars; every other entry or item keeps flow style (`- {name: exa, enabled: true}`). Nested arrays inside a flow item and empty arrays/objects stay flow (`[]`, `{}`).
- Scalars follow js-yaml 4.1.1 (indent 2, unlimited width, single quoting, YAML 1.1 compatibility quoting such as `'y'`, `'12'`, `'2026-11-19'`), except that a multi-line string in a block position is always a literal block, even with tabs, carriage returns or control characters that js-yaml would escape. Single-line strings with such characters stay double-quoted with escapes. Numbers and key order follow JavaScript (`Number.prototype.toString`, array-index keys first), because the WebUI formats `JSON.parse` values.
- `formatToolScriptExecutionResponse` keeps literal print/return sections and renders return values and metadata fully block (`flowLevel -1`) with the same emitter.
- The C# port matches TypeScript byte for byte for shared JavaScript values. Main preserves [large integer literals](./dotnet-serialization.md#d-large-integers) in scalars and nested YAML. [ToolScript](./toolscript.md#record-numbers-and-timings) also preserves their digits through the worker, nested calls and stored results. `toolResponseFormatting.fixtures.json` is the golden set: `toolResponseFormatting.test.ts` and `ToolResponseFormattingParityTests` run it; the TypeScript test compares the single-line argument form with js-yaml.

Previous behavior, for comparison: js-yaml with `flowLevel: 1` wrote every value below a top-level key in flow style, so multi-line strings, including top-level `error` messages, were double-quoted one-liners (`error: "Traceback:\n..."`), arrays of rows were one long line, and a top-level array was a single flow sequence. The C# port quoted every non-identifier string as JSON, which diverged from the WebUI.

Request-prefix consequence, accepted once (user decision 2026-11-19): already persisted results render with the new text after deployment, so the first request of each existing Session after the upgrade changes its history prefix. No legacy rendering branch keeps the old text. Formatting is a pure function of the persisted value, so consecutive requests after the change still extend one byte-identical prefix ([D-request-prefix-stability](../overview.md#d-request-prefix-stability)).

### D-tool-call-argument-text

**User decision (2026-11-20).** Tool-call arguments have one layout on every surface that shows them as text: each top-level argument on its own line as `key: value`, with nested values in YAML flow style (`waitAnySessions: [a]`, `model: {key: opus}`, `edits: [{oldText: "a\nb"}]`). This is the js-yaml `flowLevel: 1` form the WebUI used before tool results moved to the `readable` layout; tool results keep [D-tool-result-text](#d-tool-result-text) unchanged. A collapsed card folds the lines into `waitAnySessions: [a] anotherProp: anotherValue`.

- `formatToolArguments(args, { singleLine })` (C# `ToolResponseFormatting.FormatArguments`) is the one formatter. A sole argument shows only its value and an empty argument object shows nothing, as both previews did before. A value is a string as it is, otherwise YAML flow (`formatToolArgumentValue`).
- Two variants of the layout in the shared emitter. `arguments` (expanded views) writes a top-level multi-line string as a literal block (`message: |-`). `argumentsLine` (one-line surfaces) is exactly `flowLevel 1`: such a string is a double-quoted escaped scalar, and a sole multi-line string value is escaped the same way, so line breaks in one-line text only separate arguments. The two variants are equal whenever no top-level string has a line break.
- Scalars, quoting and key order follow the shared emitter, so the C# text equals the TypeScript text; the `arguments` cases of `toolResponseFormatting.fixtures.json` run against both, and the TypeScript test checks `argumentsLine` against js-yaml.
- Main server previews (`SessionToolExecutor.ToolArgsPreview`) use the one-line variant for tools without a special case. They feed runtime status and the Inspector `Arguments` field, approval `summary`, activity summaries and the verbose channel `🛠 [tool]: ...` notice, which include one-line surfaces. Their special cases (exec/run_script/call_tool/ctl purpose or command, where a `ctl` call follows [D-ctl-summary](./ctl-command-registry.md#d-ctl-summary), edit/write file path or patch text, read path and range, `add_secret` name only) and the 200-character cap are unchanged.
- WebUI surfaces are listed with the timeline: [argument text](./webui-tool-timeline.md#d-webui-tool-call-argument-text). Approval review of the full arguments and the JSON inspector stay exact JSON.

### D-unified-edit

[2026-10-31] One model-facing `edit` accepts exactly one form: `filePath` plus a single replacement; `filePath` plus a nonempty `edits` array of replacements; or `apply_patch` alone. Each replacement takes `oldText` and `newText`, optionally `replaceAll` or `oldTextEnd`. Mixed forms and top-level replacement fields with a batch reject. There are no aliases or mode selectors. Memory tools remain separate.

Replacement search and output are literal. `oldText` must be nonempty; empty `newText` deletes. Missing matches fail even with `replaceAll:true`; default/false requires one nonoverlapping match, while true replaces all nonoverlapping matches. Every batch item matches the original source, not preceding replacements. Ranges from different items must not overlap; adjacency is valid. Validate the complete batch before one file write. No fuzzy matching, sequential batch effects or rollback is added. Patch parsing, add/update/delete, operation order and partial-file effects retain the existing patch executor.

`oldTextEnd` lets the caller replace a long block without reproducing its middle. The unique `oldText` starts the range; the first nonempty literal `oldTextEnd` found by searching from the end of `oldText` closes it. Both anchors are included. The complete range participates in overlap checks. Omit `replaceAll` entirely for that item. Only these spans report their original one-based inclusive physical lines (as for [read](#d-file-read-exact-lines-and-footer)); a final terminator belongs to the line it closes. A successful result includes `output` and `replacedLines[{editIndex,startLine,endLine}]` in source order, with zero-based input indices. Direct Session calls move the latter to `functionResponse.__meta` for the [edit card](./webui-tool-timeline.md); the model receives the readable report. Calls without spans keep the original result shape.

`UnifiedEdit` in NodePrimitives owns validation, matching and schema projection for managed Main, primitive Providers and the .NET Node. The shared TypeScript implementation supplies the earlier single/batch/replace-all and patch forms on the TypeScript CLI Node; Main adapts spans at the resident boundary. Native successful-path metadata, path expansion, physical authorization and approval remain wrapper-owned. All patch headers become authorization path facts under the `apply_patch` argument. The standalone model `apply_patch` registration is removed; the [legacy resident wire adapter](../threads/node-communication.md#d-node-thread-unified-edit) owns rolling upgrades.

[2026-12-23] When `oldText` is absent, the error of `edit` and `memory edit` shows the most similar passage with its line numbers and what differs (indentation, line endings, backslashes, hidden characters, changed, missing or extra lines), and names the failing entry of a batch, so a caller can correct the call without reading the file again. Matching stays exact: the similar passage is only reported. `EditNotFound` in NodePrimitives owns this for both tools. It looks for the text with whitespace and backslashes ignored, then for runs of characters shared with the file, and aligns only the best few places; below about 70% similarity, or beyond its size bounds, the message is unchanged. The report bounds the lines, line width and differences it shows. The TypeScript edit implementation keeps the plain message.

### D-file-read-raster-classification

[2026-10-19] Canonical file reads classify PNG, JPEG, WebP, GIF and BMP by their byte signatures rather than filename suffixes. After stat/directory handling, read at most 12 bytes through the same target-local `FileOperations` before choosing the existing whole-image or text path. Missing or misleading suffixes cannot suppress or change a recognized image's MIME; text with an image suffix retains ordinary text, line-range and bounded oversized-file behavior. Recognized images retain the existing inline payload and whole-image read, independent of text line bounds. This is type recognition, not full image validation or transcoding; image promotion, Blob validation and provider format acceptance remain with their existing owners. `rasterImageMime` is pure shared code with no image-decoder dependency.

### D-file-read-audio

[User decision, 2026-12-12] `read` of an audio file listens. After the raster check, `readAudioFile` reads the first and last MiB through the same `FileOperations`; a supported clip (`audioClip.ts`: WAV, MP3, Ogg, M4A/MP4 audio, WebM audio, recognized by header, with container duration; an MP3 without a frame count is read whole and its frames counted) within 20 minutes and 37 MiB returns `[Audio loaded: <path>, <m:ss>]` plus audio `inlineData` (with `name` and `path`), which Main stores as an audio part. Over the limits it returns only a sentence with MIME, size and duration and an `ffmpeg … -c copy` hint to cut a segment. Video containers and other bytes keep the binary/text path. The .NET `AudioRead` gives Main and the .NET Node the same answer. Contract: [D-audio-native-input](../threads/image-blob-lifecycle.md#d-audio-native-input).

### D-bounded-file-read-excerpts

Non-image file reads above 1 MiB must not full-read or decode their source before model output handling. `fileToolCore` and persistent exec logs use the same `boundedTextExcerpt` helper: 5,000-byte head/tail samples, UTF-8-aware suspicious-byte scoring with a strict greater-than-10% binary threshold, valid UTF-8 C0/C1 control preservation, visible `\xNN` conversion only for invalid UTF-8 or genuine sample-boundary fragments, and 64-byte binary hex previews. Real file/log boundaries remain invalid rather than tolerated; only the appropriate sample cut can be tolerated. Every read footer reports `File size: N bytes.` from the stat-time whole source size; file reads retain the source file as complete durable content rather than creating a saved-output copy. If `\xNN` is emitted, foreground/read metadata identifies it as a Foxwarm display conversion rather than literal source content. Explicit line ranges use the shared LF/CRLF/bare-CR scanner and stop after a finite selected line's complete terminator. Retained text excerpts use the scanner-owned selected ending to place `---` without an extra LF. Binary hex previews are wholly tool-authored and always receive one normal LF before their footer rather than inheriting the source ending.

### D-file-read-exact-lines-and-footer

[2026-09-05] Canonical text-file `read` uses physical lines delimited by LF, CRLF, or bare CR. Empty files have zero lines; each terminator closes one line without creating a virtual line after EOF; remaining nonempty EOF bytes form the final nonterminated line. Every selected line includes its original recognized terminator when present, including the final selected line, and spaces/tabs count as content. Ordinary retained text keeps existing UTF-8 decoding rather than promising arbitrary invalid-byte round trips; bounded excerpts keep their existing conversion/binary safeguards. Ordinary whole/range reads always append a metadata footer containing exact total lines and `File size: N bytes.`. If selection includes the physical final nonempty line and the file has no trailing terminator, insert one tool LF before `---` and state `File has no trailing newline.`; otherwise add no separator and use the selected final line's LF, CRLF, or bare CR. Selected empty lines keep their terminators and receive an empty-content footer note. Zero-line and reversed normalized ranges use a nonempty tool-authored notice. Large no-range reads do not scan for lines; explicit large ranges report total lines only when their existing bounded scan reaches EOF. Fractional bounds are floored and `0` remains omitted for canonical read execution.
- `CLI_NODE_CAPABILITIES` advertises unified `edit` plus the legacy `apply_patch` wire definition for older Main. Current Main projects only `edit` to models. Node-specific path copy remains environment-owned. Tests cover schema/runtime behavior without pinning editorial wording.
- Directory reads are paginated (50 items default) with navigation hints
- File and directory read `startLine`/`endLine` values of `0` are treated as omitted, matching master-side read compatibility for optional numeric placeholders
- Native CLI transfer functions enforce path traversal restrictions by default and retain unique temporary publication/cleanup. Primitive transfer composition instead uses bounded binary reads and 1 MiB writes (`w`/`wx` first, `a` later); a later failure leaves the ordinary partial prefix without replay or rollback. Metadata/digest receipt builders are shared with native Main/CLI wrappers. FileOperations supports binary append, and ordinary model file tools retain their existing create/replace semantics.
- Exec cwd validation produces concise error messages preserving the failure reason, cwd source, raw cwd, and resolved cwd
- Output exceeding `INLINE_OUTPUT_LIMIT` (10K chars) is truncated with a pointer to the log file
- Node patch matching and bounded failed-hunk errors follow [D-apply-patch-context-matching](./shared-apply-patch.md#d-apply-patch-context-matching) and [D-apply-patch-context-diagnostics](./shared-apply-patch.md#d-apply-patch-context-diagnostics); filesystem tests verify that a failed hunk neither changes that file nor rolls back earlier successful Unicode edits.
- Node `apply_patch` success and partial-failure summaries use the shared per-operation formatter, including per-file add/update counts; the count contract is canonical in [D-apply-patch-change-counts](./shared-apply-patch.md#d-apply-patch-change-counts).
- `parseSessionLinkText` preserves surrounding text while linking legacy references and recognized public Session fields without message-type branches. The field-name and alias contract is canonical in [D-webui-session-field-links](./webui-chat-shared.md#d-webui-session-field-links).

## Integration

- `CLI_NODE_CAPABILITIES` is consumed by the orchestration layer to register available tools with the LLM
- `nodeTools` object is the primary interface invoked by the node runtime when dispatching tool calls
- `execCwd` utilities are used by `exec` to resolve and validate working directories before spawning processes
- `nodeFileTransfer` supports inter-node file transfer operations (read/write with base64 encoding and SHA-256 verification)
- `toolResponseFormatting` produces the tool-result text for the TypeScript CLI Node and the WebUI full-result view; the C# Main port (`ToolResponseFormatting`/`ToolResponseYaml`) produces the same text for every C# provider serializer and the external Claude runtime ([D-tool-result-text](#d-tool-result-text))
- `webuiToolRendering` supplies pure, testable helper logic for WebUI session-link text parsing and streaming partial tool-call guards
- `foxwarmMarkup` supplies one attribute/nested-text escaping and attachment-tag implementation to root channel code and WebUI previews.
- `estimateTokenCount` is shared across master and node packages for context budget management
- Re-exported from `index.ts` as the public API surface of the `shared` package

Browser automation is not part of this package: the `browser_*` tools are owned by the [managed browser host](./browser-host.md), and the package has no browser dependency.

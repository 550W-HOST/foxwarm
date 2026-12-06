# Unit: Image blobs, codecs, transport, and provider parts

Files: `dotnet/Foxwarm/Images/HeifDecoder.cs`, `dotnet/Foxwarm/Images/ImageBlobStore.Provider.cs`, `dotnet/Foxwarm/Images/ImageBlobStore.cs`, `dotnet/Foxwarm/Images/ImageTokenEstimate.cs`, `dotnet/Foxwarm/Images/ImageTransport.cs`, `dotnet/Foxwarm/Images/ProviderImageDedup.cs`, `dotnet/Foxwarm/Images/RasterCodec.cs`, `dotnet/Foxwarm/Images/ImageInputPolicy.cs`, `dotnet/Foxwarm/Images/TiffMetadata.cs`, `dotnet/Foxwarm/Images/RasterCrop.cs`

## Purpose

Stores canonical image blobs, probes/decodes raster and HEIF data, converts API transport forms, deduplicates provider payloads, and estimates image tokens.

Storage: originals go through the context's image `IBlobStore` ([storage context](./storage-context.md#blobs)).

## Stable methods and callers

- `ImageBlobStore` owns canonical blob paths, session references, cleanup/export, and hydration of inline/ref image parts.
- Shared [native primitives](./dotnet-node-primitives.md) own `RasterImageMime.Detect`, which recognizes PNG/JPEG/WebP/GIF/BMP from at most twelve header bytes without decoding or validating the file. Native/provider file reads and hosted Responses image classification share it; hosted generation still excludes BMP.
- `RasterCodec.Probe/Decode` and `HeifDecoder` normalize dimensions, MIME/orientation, transparency, and encoded variants.
- `ImageTransport` registers JSON converters for image references/inline forms; `ProviderImageDedup` emits refs-only provider parts when a canonical image has already been sent; `ImageTokenEstimate` supplies bounded model cost estimates. `HydrateAsync(imageInput: false)` marks ordinary-vision parts unsupported for a text-only concrete target under [D-image-provider-image-input](../threads/image-blob-lifecycle.md#d-image-provider-image-input); `ProviderImageParts` emits the label and placeholder text.

Callers: `WebUIChannel.Images/Files`, `PersistentSessionAuthorityStore.LoadAsync` image externalization, `ProviderImageParts`, Responses/Anthropic/Completions serializers, and file delivery.

## Contract and side effects

A transport reference is not itself an authority record: canonical blob identity and ownership remain in `ImageBlobStore`/Session metadata. Load externalization is tolerant for existing stored data where the current caller requests non-strict hydration; provider serializers must not mutate active history while adapting image parts. `RasterCodec.Variant` carries encoded dimensions; hydration keeps them on cloned parts in the `ProviderImageParts` weak side table, including cache hits and deduplicated occurrences. These dimensions never enter canonical references. Subsequent [text redaction](./model-text-redaction.md) edits the owned prepared copy in place, retaining hydrated part identities and their unsupported/deduplication/dimension state. Limits and label behavior are owned by [provider-request optimization](../threads/image-blob-lifecycle.md#d-image-provider-request-optimization). Browser URLs are authenticated host routes, not public filesystem paths. Externalized MCP image occurrences retain their per-image `annotations` and `_meta` beside the reference, including the native ToolScript projection; audio and binary resources are not routed to an image decoder.

`ImageInputPolicy` shares byte-first admission between browser preparation and visual provider hydration: strictly more than 32 MiB or 64 × 1024 × 1024 pixels is file-only. Raster and HEIF metadata probing precedes pixel conversion; a bounded first-directory TIFF/BigTIFF dimension reader covers the generic upload preflight without adding TIFF pixel decoding or provider format conversion; byte-over-limit input needs no decoder. Canonical raster storage probes dimensions without the vision cap, retaining original bytes and image IDs. Provider-only fallback replaces an existing image descriptor with a file descriptor on its actual Node, or retains an actionable image ID without exposing private blob paths or creating/transferring a file. Tool fallbacks are placed in the matching existing function-response occurrence so all three serializers preserve them. Canonical history, authority JSON and Archive are unchanged by hydration.

Model image input is limited to PNG, JPEG, WebP, GIF and HEIF, plus TIFF at ingress for its existing metadata preflight. Channel ingress classifies other `image/*` types such as SVG as ordinary files. For an image-capable target, ordinary visual provider hydration checks the MIME after reading the original; a retained reference whose MIME is not PNG/JPEG/WebP/GIF/HEIF (for example existing SVG, TIFF or BMP history) receives the same provider-only file fallback with unsupported-format wording instead of inline data. Unreadable, out-of-scope or corrupt ordinary-vision references in supported formats still fail before file fallback. Text-only targets keep the earlier `imageInput:false` path without reading the original; native replay and nonvisual assistant parts retain their own eligibility rules. Supported-format legacy inline payloads that cannot be validated retain the previous serializer-owned behavior. Native generated-image eligibility is decided before reading a referenced original: a producer-shaped assistant generated part with known source/destination concrete keys retains its reference and provenance, without inline bytes, when the destination cannot perform native Responses replay. Existing serializers emit the bounded no-image-content/local-ID guidance. History-compatible Responses replay, using the captured catalog [projection](./model-configuration.md#native-history-compatibility) at hydration and serialization, reads and verifies the original, while later ordinary tool vision remains byte-first. Other nonvisual assistant inputs keep their existing protocol-specific validation, including HEIF checks, rather than becoming new file transfers. HEIF metadata uses the existing pinned native decoder owner without allocating an RGBA plane; its other native container safety limits remain in force.

## Design decisions

### D-tool-result-image-reference

[2026-09-19] A tool result may hand back an image either as inline bytes or as a canonical part referencing bytes already stored in the image Blob store. The reference form keeps base64 out of the tool result, session history, and request journal, and it is accepted only when every identity field is present and the Blob id names a safe raster type, so ordinary JSON cannot be mistaken for an image. The referenced bytes are read back before the part becomes session-visible, so a missing or corrupt Blob fails the tool result explicitly rather than producing a dangling image or a silently empty one. The materialized part reuses the tool-result image id convention (`<toolUseId>#<n>`) that the inline form already establishes, keeps the source reference and its byte metadata unchanged, and deliberately does not copy assistant-image provenance or provider metadata into a tool result.

`RasterCrop` owns pixel decoding, rectangle checks and encoded crop output for file delivery and the [isolated hosted decoder](./hosted-image-decoder.md). Session lookup, source authorization and tool output formatting remain in `SessionManager.FileDelivery`.

## Tests

`ImagePipelineTests` covers original-byte identity, safe tool-carried references and state-confined legacy references. `ImageLegacyLifecycleTests` preserves an existing reference across move, fork, deletion and restart. `UnsupportedImageInputTests` verifies provider-only file fallback; `ImageCodecTests` uses synthetic HEIC assets for native decoding and variants. `GeneratedImageReplayAdmissionTests` exercises compatible native replay and foreign-model file guidance after loss of an original blob.

The optional decode-chain build and licensing prerequisites are documented in `docs/native-image-prerequisites.md`; the helper is `dotnet/scripts/build-image-decoder.sh`.

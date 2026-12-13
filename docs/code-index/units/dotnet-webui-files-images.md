# Unit: WebUI files, images, and uploads

Files: `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Files.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.AgentFiles.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Images.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUiUploadedFiles.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUiDownloadSignatures.cs`

## Purpose

Validates upload/download/image requests and delegates canonical blob, file-delivery, Session attachment, and provider-safe image operations.

## Stable methods and callers

`WebUIChannel.Files` resolves bounded deployment-relative paths and file-delivery references through `SessionManager.FileDelivery`; `Images` resolves canonical refs/inline parts through `ImageBlobStore` and converts transport; `WebUiUploadedFiles` owns multipart/temporary upload lifecycle and limits. Shared `ChannelFileNames` in [external channels](./dotnet-external-channels.md) owns storage naming and escaped descriptor grammar; Telegram does not reuse the browser staging/admission path.

## Contract and side effects

Normal HTTP auth and Session/agent ownership checks precede file/image effects. Browser-visible URLs are authenticated deployment-relative routes, not local paths. Upload success creates/returns a staged file descriptor; it does not imply active Session history or model-turn commit. Unsupported/missing image data is reported explicitly to the image/model boundary.

Multipart upload first stages bytes under `Path.GetTempPath()/foxwarm-uploads` on Main, using the Source random basename plus original extension. This is OS-temporary staging, not instance state or backup authority. The upload route accepts an inclusive 1 GiB **per-file** limit. A declared multipart `Content-Length` above 1 GiB is rejected with 413 before body consumption (including multipart overhead); chunked requests retain the per-file boundary rather than acquiring a new aggregate cap. Scoped callers must supply `sessionId` in the query, and binding checks run before multipart parsing; administrator uploads do not require a Session query. Live revocation aborts tracked body reads and prevents staging publication. Scoped identity/Session ownership and revocation remain in the existing in-memory access owner. Only supported image input formats (`ImageInputPolicy.IsImageInput`: PNG, JPEG, WebP, GIF, HEIF, TIFF) are image candidates; SVG and other `image/*` types become ordinary file descriptors. Image ingress first checks the original byte length, then bounded metadata (including first-directory TIFF/BigTIFF dimensions); inputs above 32 MiB or 64 × 1024 × 1024 pixels become ordinary file descriptors, without a canonical image part. Invalid metadata retains the existing ingress validation/failure path rather than being treated as evidence of oversize. Main-hosted original files are copied from the validated staging handle without whole-file materialization; the handle permits deletion so identity revocation can still remove staging on Windows; existing remote destinations retain their ordinary whole-file Node transport. Normal preparation consumes/deletes the staged source; abandoned files follow OS temporary-storage policy without a new scanner, migration or cleanup service. Message preparation saves attachments in the Agent's Main storage regardless of the Session's execution Node and returns that Node/path in descriptors and partial saved-file results. Canonical image blobs, authenticated downloads, Session history and Archive stay Main-owned. Administrator target selection does not impersonate a model tool caller or require its Node read/write grants. See the [file consumers unit](./external-node-files.md).

`WebUiDownloadSignatures.Issue`/`Verify` implement the [download capability contract](../modules/webui.md#d-webui-download-capabilities) with the Source HMAC format and 15-minute lifetime. Its fixed string/null array uses `JsonStringQuoting.Append` for JSON.stringify-compatible supplementary Unicode, lowercase control escapes and string escaping, without changing general authority serialization or journal bytes. Administrator-only `POST /api/download/sign` and `POST /api/blobs/{blobId}/download` return action-local relative URLs and expiry. `HttpServer` accepts ordinary credentials or a verified capability only on GET/HEAD endpoints marked with `WebUiDownloadResource`; global/path issuance, other methods and unrelated API routes retain the normal administrator gate. Scoped Session-blob issuance uses its own live scope/reference boundary. An invalid signature never overrides valid credentials. Global blob routes remain administrator-only unless an independent resource signature authorizes the read. Session blob routes validate active or committed effective Archive image references for scoped users, and scoped continuous image URLs retain the committed sequence. The Session route ID occupies the existing Source MAC namespace slot. Valid grants outlive ordinary identity revocation; issuance and reference checks are owned by [shared access](./dotnet-access-identities.md).

Without master, `RegisterFileRoutes` registers the file-delivery adapter and `WebUIChannel.AgentFiles`' store routes instead of the physical path routes: `GET`/`HEAD /api/agents/{agentId}/files` reads one committed version through `IAgentStore` (kind and length from `Kind` for HEAD, without reading content) and `POST .../files/download` issues an `agent-file` grant ([contract](../modules/webui.md#d-webui-download-capabilities)). The Agent name and store path are checked (`AgentCatalog.IsValidName`, `AgentFilePaths.Problem`) before any store access. GET serves byte ranges of the verified bytes and uses the physical download route’s `PreviewMime` allowlist for inline media.

The WebUI file-delivery adapter remains registered during ApplicationStopping so accepted owners can settle; ApplicationStopped releases it after the shared host drains owners.

Path downloads retain regular-file/open-handle checks and streaming disposal. Filename overrides sanitize separators/control characters and limit the disposition name to 255 characters. Path previews (`preview=1`, `PreviewMime`) are inline only for PNG/JPEG/GIF/WebP and the video and audio extensions the file viewer plays (MP4/M4V/WebM/MOV, MP3/M4A/AAC/Ogg/Opus/WAV/FLAC); active/unknown files remain attachment/octet-stream. Path downloads answer byte ranges (`206`, `Accept-Ranges`), signed or not, which the viewer's players need to seek. Blob display retains safe-raster and supported audio MIME, immutable caching and existing authenticated URLs; explicit `preview=0` requests an attachment with the original name, while legacy authenticated `download=1` remains readable. GET/HEAD preserve content length and `nosniff`, without an authentication redirect. Relative issuance responses preserve nested deployment prefixes.

## Design decisions

### D-webui-channel-workspace-removal

Removed browser workspace routes stay removed. File downloads support explicit tool/file actions but do not recreate a general browser filesystem editor.

## Open Questions

- **Streaming one store version.** The Agent-store download route reads the whole committed version into memory (`IAgentStore.ReadAsync`), bounded by the store's per-file limit (64 MiB by default); accepted for now (coordinator, 2026-12-03). Large files would need a streaming read of a single version with its length and digest verified at the end.

## Tests

`ProviderFileConsumerTests` also checks over-byte browser originals through the existing executable Provider file path: selection alone keeps Main storage, binding uses the actual target, exact bytes survive, and provider hydration makes no additional transfer.

`WebUiUploadedFilesTests` checks upload staging and authorization; `WebUiDownloadTests` checks signed downloads. `ImagePipelineTests`, `ImageCodecTests` and the App image-generation scenarios cover the image path.

`AsrRoutesTests.Uploads.Hosted.cs` covers shared multipart admission, release of failed staging reservations and the hosted file-byte limit.

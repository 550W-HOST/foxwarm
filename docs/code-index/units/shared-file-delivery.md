# Unit: Shared file-delivery receipt

Files: packages/shared/src/fileDelivery.ts
Secondary files: dotnet/Foxwarm/Sessions/FileDeliveryArtifact.cs, packages/shared/src/index.ts, packages/shared/src/nodeIdentity.ts, packages/webui/src/components/replyFiles.ts

## Purpose

Defines the small versioned delivery receipt shared by Main, trusted Session workers, and WebUI reply-file projection. Its end-to-end contract is [D-reply-file-deliveries](../threads/webui-attachment-presentation.md#d-reply-file-deliveries).

## Public symbols and function index

- `FileDeliveryArtifact` — the receipt: a delivery ID, exact session/channel target, original name/MIME/byte size, source Node, and exactly one download location. Version 1 names a Main-owned physical path (`downloadPath`, `downloadNodeId: "master"`). Version 2 names either that physical path or an Agent-store location `location: {kind: "agent", agent, path}` (`FileDeliveryStoreLocation`, with no `downloadPath`/`downloadNodeId`). No bytes, arbitrary URLs, or channel-result arrays.
- `parseFileDeliveryArtifact(value)` — accepts versions 1 and 2. It accepts native and qualified source identities up to the canonical `MAX_CORE_NODE_ID_LENGTH` without adding a new identity grammar, and returns a closed clone after version, string-length, basename, location, and nonnegative safe-integer size checks. A physical location is an absolute path with storage Node `master`. A store location has an Agent-name-shaped `agent` and a relative `/`-separated `path` with no empty, `.` or `..` segment, backslash or control character. A version-2 value with both or neither location, a version-1 value with only a store location, and every other malformed value is not promoted into a file card.

## D-file-delivery-receipt-v2

**Approved design (hosted Code and file delivery §4.5, 2026-12-03).** Writers emit version 2 only for a store location: Main without master (`FileDeliveryArtifact.CreateStored`). File mode and the master-host profile keep writing version 1 unchanged (`FileDeliveryArtifact.Create`). Readers accept both versions, so a Session moved between profiles keeps rendering its old cards. A store location names a file in the receiving Agent's own store; the receipt grants nothing, and each download is authorized by [the store download route](../modules/webui.md#d-webui-download-capabilities).

## Integration and tests

Main emits receipts only on successful returns; without master, the store copy whose receipt doesn't reach a successful result is removed again (by its own generation). The fixed file-delivery response preserves them after validation; optional absence remains read-old compatible. The UI filters target and error ownership separately and never treats a receipt as an access capability. Existing download authentication still governs each request. Pure reply-file tests and Main file-delivery service tests exercise invalid values and remote-cache provenance; `replyFiles.test.mjs` covers the version-2 shapes and refusals. The real executable-Provider transfer integration covers maximum-length qualified source IDs through both direct and reverse delivery receipts, with the same boundary used by Worker image routing.

// Agent import: the import side of the transfer API, layered on agentTransfers.ts (the shared job
// list, polling, export and Unfreeze). The upload is in agentTransferUpload.ts; the section, card
// and preview are AgentTransferImport*.tsx and AgentTransferPreview.tsx.
// Contract: docs/code-index/units/agent-transfer-import.md.
import { call, describeError, describeFailure, jobPath, json, TRANSFERS, TransferError, type TransferJob } from './agentTransfers'
import { t } from './i18n/core'
import type { PlainMessageKey } from './i18n/core'

/** Upload part size; the job lists each part's SHA-256 in `partSha256`. */
export const PART_SIZE = 1_048_576

export const importApi = {
  create: (body: { requestId: string; bytes: number; partSha256: string[] }) =>
    call<TransferJob>(TRANSFERS, json('POST', { ...body, operation: 'import' })),
  plan: (id: string, importAs?: string) => call<TransferJob>(`${jobPath(id)}/plan`, json('POST', importAs ? { importAs } : {})),
  commit: (id: string, body: { requestId: string; planRevision: string; displayName: string }) =>
    call<TransferJob>(`${jobPath(id)}/commit`, json('POST', { ...body, reviewed: true })),
  putPart: (id: string, index: number, part: Blob, signal?: AbortSignal) =>
    call<null>(`${jobPath(id)}/parts/${index}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: part, signal }),
}

// Codes only an import raises, and those an import means differently from an export: its
// `too_large` and `invalid_package` are about the package, not the Agent being exported.
const IMPORT_ERRORS: Record<string, PlainMessageKey> = {
  invalid_agent: 'agentTransferImport.error.invalidAgent',
  invalid_part: 'agentTransferImport.error.invalidPart',
  part_conflict: 'agentTransferImport.error.partConflict',
  missing_parts: 'agentTransferImport.error.missingParts',
  stale_plan: 'agentTransferImport.error.stalePlan',
  plan_blocked: 'agentTransferImport.error.planBlocked',
  too_large: 'agentTransferImport.error.tooLarge',
  invalid_package: 'agentTransferImport.error.invalidPackage',
  unsupported_version: 'agentTransferImport.error.unsupportedVersion',
  digest_mismatch: 'agentTransferImport.error.damaged',
  quota_exceeded: 'agentTransferImport.error.quota',
  publication_failed: 'agentTransferImport.error.publicationFailed',
}

/** Import codes whose server text names something the copy can't (the version, the package problem). */
const SHOW_SERVER_TEXT = new Set(['unsupported_version', 'invalid_package'])

/** An import failure in copy; other codes read as for an export. */
export function describeImportFailure(failure: { code?: string; status?: number; serverText?: string }): { message: string; detail?: string } {
  const key = failure.code ? IMPORT_ERRORS[failure.code] : undefined
  if (!key) return describeFailure(failure)
  return { message: t(key), detail: SHOW_SERVER_TEXT.has(failure.code!) && failure.serverText ? failure.serverText : undefined }
}

export const describeImportError = (error: unknown) => error instanceof TransferError ? describeImportFailure(error) : describeError(error)

/** The names of the secrets the package leaves out, from the report's preview. */
export const omittedSecrets = (job: TransferJob) => (job.report?.details || []).filter(detail => detail.kind === 'secret').map(detail => detail.name)

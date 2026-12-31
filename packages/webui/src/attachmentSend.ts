export interface ReferencedFile {
  ref: string
  file: File
}

export interface UploadedReferencedFile {
  ref: string
  path: string
  filename: string
  mimeType: string
  size?: number
}

export function buildAttachmentUploadName(ref: string, originalName: string): string {
  if (!/^attachment[1-9]\d*$/.test(ref)) throw new Error('Invalid attachment reference')
  return `${ref}_${originalName || 'attachment'}`
}

export async function uploadReferencedFiles(
  attachments: readonly ReferencedFile[],
  uploadUrl: string,
  fetchImpl: typeof fetch = fetch,
  sessionId?: string,
): Promise<UploadedReferencedFile[]> {
  const uploaded: UploadedReferencedFile[] = []
  for (const { ref, file } of attachments) {
    const formData = new FormData()
    formData.append('file', file, buildAttachmentUploadName(ref, file.name))
    const targetUrl = sessionId ? `${uploadUrl}?sessionId=${encodeURIComponent(sessionId)}` : uploadUrl
    const response = await fetchImpl(targetUrl, { method: 'POST', body: formData })
    if (!response.ok) {
      const detail = await response.json().catch(() => null) as { error?: string; code?: string } | null
      if (response.status === 401 || response.status === 403) throw new MessageSendError(response.status, detail?.code, detail?.error)
      throw new AttachmentUploadError(file.name, detail?.error)
    }
    const data = await response.json()
    if (!data || typeof data.path !== 'string' || !data.path) throw new AttachmentUploadError(file.name, `Invalid upload response for ${file.name}`, `Invalid upload response for ${file.name}`)
    uploaded.push({
      ref,
      path: data.path,
      filename: typeof data.filename === 'string' && data.filename ? data.filename : file.name,
      mimeType: typeof data.mimeType === 'string' && data.mimeType ? data.mimeType : file.type || 'application/octet-stream',
      ...(typeof data.size === 'number' ? { size: data.size } : {}),
    })
  }
  return uploaded
}

// The server's image input formats and size limit (ImageInputPolicy); anything else is an ordinary file there.
const IMAGE_INPUT_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/heic', 'image/heif', 'image/tiff'])
const MAX_IMAGE_INPUT_BYTES = 32 * 1024 * 1024

export const isImageInput = (mimeType: string, size: number): boolean => IMAGE_INPUT_TYPES.has(mimeType) && size <= MAX_IMAGE_INPUT_BYTES

/** Object URLs by attachment ref for the pending send row; the caller revokes them when the row goes. */
export function createPreviewImages(attachments: readonly ReferencedFile[], uploaded: readonly UploadedReferencedFile[]): Map<string, { mimeType: string; data: string; url: string }> {
  const images = new Map<string, { mimeType: string; data: string; url: string }>()
  for (const { ref, mimeType } of uploaded) {
    const file = attachments.find(item => item.ref === ref)?.file
    // Formats the browser can't draw wait for the server's converted copy.
    if (!file || !isImageInput(mimeType, file.size) || /heic|heif|tiff/.test(mimeType)) continue
    images.set(ref, { mimeType, data: '', url: URL.createObjectURL(file) })
  }
  return images
}

export async function postReferencedMessage(
  url: string,
  body: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    throw new MessageSendError(response.status, typeof data?.code === 'string' ? data.code : undefined, typeof data?.error === 'string' && data.error ? data.error : undefined,
      data?.code === 'notify_unavailable' && typeof data.sessionId === 'string' ? { sessionId: data.sessionId, reason: String(data.reason) } : undefined)
  }
  return response.json().catch(() => null)
}

/** An attachment the server did not take; `detail` is the server's own error text, when it sent one. */
export class AttachmentUploadError extends Error {
  constructor(readonly fileName: string, readonly detail?: string, message = detail ? `Failed to upload ${fileName}: ${detail}` : `Failed to upload ${fileName}`) {
    super(message)
  }
}

/** A refused message; `code` is the server's stable error code, when it sends one (for example `agent_frozen`). */
export class MessageSendError extends Error {
  constructor(readonly status: number, readonly code?: string, readonly detail?: string, readonly notify?: { sessionId: string; reason: string }) {
    super(`Failed to send message (${status})`)
  }
}

export function toLegacyUploadedFiles(files: readonly UploadedReferencedFile[]): Array<{ path: string; filename: string; mimeType: string }> {
  return files.map(({ path, filename, mimeType }) => ({ path, filename, mimeType }))
}

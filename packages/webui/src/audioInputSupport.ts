type AudioInputModel = { key: string; audioInput?: boolean }
type DraftAttachment = { mimeType?: string | null }

// Audio is opt-in per model: anything but an explicit true keeps it from the model.
export function modelLacksAudioInput(models: readonly AudioInputModel[], modelKey: string | null | undefined): boolean {
  if (!modelKey) return false
  const model = models.find(item => item.key === modelKey)
  return !!model && model.audioInput !== true
}

export function isAudioMimeType(mimeType: string | null | undefined): boolean {
  return (mimeType || '').toLowerCase().startsWith('audio/')
}

export function shouldShowAudioInputHint(
  models: readonly AudioInputModel[],
  modelKey: string | null | undefined,
  attachments: readonly DraftAttachment[],
): boolean {
  return modelLacksAudioInput(models, modelKey) && attachments.some(attachment => isAudioMimeType(attachment.mimeType))
}

// Whole seconds, as the browser's player shows them.
export function formatAudioDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const pad = (value: number) => String(value).padStart(2, '0')
  return seconds >= 3600
    ? `${Math.floor(seconds / 3600)}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`
    : `${Math.floor(seconds / 60)}:${pad(seconds % 60)}`
}

import { API_BASE_PATH } from './config'

export type WebUiBranding = { instanceName: string; tabIcon: string }

export function normalizeWebUiBranding(value: unknown): WebUiBranding {
  const raw = value && typeof value === 'object' ? value as Partial<WebUiBranding> : {}
  return {
    instanceName: typeof raw.instanceName === 'string' ? raw.instanceName : '',
    tabIcon: typeof raw.tabIcon === 'string' ? raw.tabIcon : '',
  }
}

export async function saveWebUiBrandingField(
  field: keyof WebUiBranding,
  value: string,
  update: (merge: (current: WebUiBranding) => WebUiBranding) => void,
  fallbackError = field === 'instanceName' ? 'Failed to save instance name' : 'Failed to save tab icon',
): Promise<void> {
  const response = await fetch(`${API_BASE_PATH}/webui/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ [field]: value }),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data?.error || fallbackError)
  const saved = normalizeWebUiBranding(data?.settings)[field]
  // Another save may have updated the other field while this request was pending.
  update(current => ({ ...current, [field]: saved }))
}

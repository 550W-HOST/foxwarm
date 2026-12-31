import { isMember } from '../memberAccess'
import { createContext, useContext, useEffect, useMemo, useState } from 'react'
import { refreshPlatformUsage, usePlatformUsageSnapshot } from '../platformUsage'
import { parseTransferCapability } from '../agentTransfers'
import { MANAGEMENT_SECTIONS, SETUP_SECTION_IDS, SIMPLE_SECTION_IDS, type ManagementSection } from './sections'
import { useLiveSystemRows } from '../components/SystemShared'
import type { WebhookRow } from '../systemWebhooks'
import { t } from '../i18n'
import { API_BASE_PATH, CONNECTIONS_API } from '../config'
import { fetchSignInMethods, offersAccounts } from '../cloudSpace'

/** Only the flags needed by navigation survive outside the settings editor. */
export function managementAvailability(status: {
  capabilities?: { managedChannels?: boolean }
  models?: { exists?: boolean; hasPlaceholderSecrets?: boolean }
  channels?: Array<{ enabled: boolean; configured: boolean; running: boolean; lastError?: string }>
}) {
  return {
    transfers: parseTransferCapability(status.capabilities),
    weixin: status.capabilities?.managedChannels !== false,
    ownModels: status.models?.exists,
    placeholderKeys: status.models?.hasPlaceholderSecrets,
    channelsAttention: status.channels?.some(channel => channel.enabled && (!channel.configured || !channel.running || !!channel.lastError)),
  }
}
export type ManagementAvailability = ReturnType<typeof managementAvailability>

/** The same account and model offers drive navigation, direct links and the Models panel.
 * First run lives outside Management, so it never probes either endpoint. */
export function useManagementOffers(enabled: boolean) {
  const [members, setMembers] = useState<boolean>()
  const [connections, setConnections] = useState<boolean>()
  const [github, setGitHub] = useState(false)
  const [connectionsFailed, setConnectionsFailed] = useState(false)
  const [connectionsRevision, setConnectionsRevision] = useState(0)
  // Usage refreshes the same snapshot, so Models shows what Usage last read.
  const platform = usePlatformUsageSnapshot()
  const [platformFailed, setPlatformFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!enabled || isMember()) return
    const controller = new AbortController()
    setConnectionsFailed(false)
    // The answer also keeps the startup screen's Cloud-space marker current.
    void fetchSignInMethods(`${API_BASE_PATH}/auth/methods`, controller.signal).then(methods => {
      if (controller.signal.aborted) return
      setMembers(offersAccounts(methods))
      if (methods === undefined) return setConnectionsFailed(true)
      // Only a Cloud space can offer connections, and only a top-level page can leave for one.
      if (!methods?.hosted || window.top !== window) return setConnections(false)
      return Promise.allSettled(['cloudflare', 'github'].map(provider =>
        fetch(`${CONNECTIONS_API}/${provider}`, { cache: 'no-store', signal: controller.signal })
      )).then(results => {
        if (controller.signal.aborted) return
        const offered = results.map(result => result.status === 'fulfilled' && ![403, 404].includes(result.value.status))
        setGitHub(offered[1])
        const failed = !offered.some(Boolean) && results.some(result => result.status === 'rejected')
        setConnections(failed ? undefined : offered.some(Boolean))
        setConnectionsFailed(failed)
      })
    }).catch(() => { if (!controller.signal.aborted) setConnectionsFailed(true) })
    return () => controller.abort()
  }, [enabled, connectionsRevision])
  useEffect(() => {
    if (!enabled || isMember()) return
    let current = true
    void refreshPlatformUsage().then(() => {
      if (current) setPlatformFailed(false)
    }, () => { if (current) setPlatformFailed(true) })
    return () => { current = false }
  }, [enabled, revision])
  return {
    members, connections, github, connectionsFailed, retryConnections: () => setConnectionsRevision(value => value + 1),
    platform, platformFailed, refreshPlatform: () => setRevision(value => value + 1),
  }
}
export const ManagementOffers = createContext<Partial<ReturnType<typeof useManagementOffers>>>({})

export async function webhookRequest<T>(path: string): Promise<T> {
  const response = await fetch(`${API_BASE_PATH}${path}`)
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error || t('systemWebhooks.error.request', { status: response.status }))
  return payload as T
}

const readWebhooks = () => webhookRequest<{ webhooks: WebhookRow[] }>('/webhooks').then(payload => payload.webhooks || [])
export const useManagementWebhooks = (enabled: boolean) => useLiveSystemRows(readWebhooks, 'webhooks-changed', enabled && !isMember())
export const ManagementWebhooks = createContext<ReturnType<typeof useManagementWebhooks> | null>(null)

/** The Webhook list itself also works via a direct link when the list is empty. Simple mode's Settings offer only their whitelist. */
export function useOfferedSections(current: ManagementSection | null, availability: ManagementAvailability | undefined, settingsOnly: boolean, simple = false) {
  const { rows } = useContext(ManagementWebhooks)!
  const { members, connections } = useContext(ManagementOffers)
  const showWebhooks = rows.length > 0 || current === 'webhooks'
  return useMemo<readonly ManagementSection[]>(() => isMember() ? ['tasks'] : simple ? SIMPLE_SECTION_IDS : (settingsOnly ? SETUP_SECTION_IDS : MANAGEMENT_SECTIONS).filter(section => {
    if (section === 'members') return !!members
    if (section === 'connections') return !!connections
    if (section === 'transfers') return !!availability?.transfers
    if (section === 'webhooks') return showWebhooks
    return true
  }), [simple, settingsOnly, availability?.transfers, members, connections, showWebhooks])
}

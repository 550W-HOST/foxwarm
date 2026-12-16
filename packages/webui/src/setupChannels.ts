import { isMap, isScalar, isSeq, parseDocument, type YAMLMap } from 'yaml'
import { API_BASE_PATH } from './config'
import { t } from './i18n/core'
import { secretNameFromReference } from './setupModels'

export type ChannelStatus = {
  channelId: string
  type: string
  running: boolean
  configured: boolean
  enabled: boolean
  managed: boolean
  lastError?: string
  missingSecrets?: string[] | null
}

export function channelError(row: ChannelStatus) {
  return row.missingSecrets?.length
    ? t('management.channels.missingCredential', { names: row.missingSecrets.join(', ') })
    : row.lastError
}

export const channelNames = {
  telegram: 'management.channels.telegram',
  weixin: 'management.channels.weixin',
  wework: 'management.channels.wework',
  qqbot: 'management.channels.qqbot',
  matrix: 'management.channels.matrix',
} as const
export type Adapter = keyof typeof channelNames
export const adapters = Object.keys(channelNames) as Adapter[]
export type Method = 'socket' | 'hook' | 'callback'
export const methods = ['socket', 'hook', 'callback'] as const
export const fields = {
  telegram: ['botToken'],
  matrix: ['homeserver', 'botUserId', 'accessToken'],
  weixin: [],
  qqbot: ['appId', 'clientSecret'],
  socket: ['botId', 'secret'],
  hook: ['webhookUrl'],
  callback: ['listenPort', 'listenPath', 'token', 'encodingAESKey'],
} as const
export type Field = (typeof fields)[keyof typeof fields][number]
export const labels = {
  botToken: 'management.channels.botToken',
  homeserver: 'management.channels.homeserver',
  botUserId: 'management.channels.botUserId',
  accessToken: 'management.channels.accessToken',
  appId: 'management.channels.appId',
  clientSecret: 'management.channels.clientSecret',
  botId: 'management.channels.botId',
  secret: 'management.channels.secret',
  webhookUrl: 'management.channels.webhookUrl',
  listenPort: 'management.channels.listenPort',
  listenPath: 'management.channels.listenPath',
  token: 'management.channels.token',
  encodingAESKey: 'management.channels.encodingAESKey',
} as const
export const credentials = new Set<Field>(['botToken', 'accessToken', 'clientSecret', 'secret', 'webhookUrl', 'token', 'encodingAESKey'])
export type Values = Partial<Record<Field, string>>
export type ChannelChanges = Record<string, unknown>
export type Instance = {
  id: string
  type: Adapter
  method: Method
  // For a credential keep only a reference name or a marker for a configured literal.
  values: Values
  users: string[]
  mention: boolean
  allowAll: boolean
  otherAccess: boolean
  missing: Field[]
}

export function nextName(prefix: string, used: readonly string[]) {
  let name = prefix
  for (let i = 2; used.includes(name); i++) name = `${prefix}-${i}`
  return name
}

export function idProblem(id: string, channels: ChannelStatus[]) {
  if (!id || /[\s:]/.test(id) || id === '<<') return t('management.channels.idFormat')
  if (['webui', 'tui'].includes(id) || channels.some(row => row.channelId === id)) return t('management.channels.idTaken')
  return ''
}

function directMap(node: unknown): node is YAMLMap {
  return isMap(node) && !node.anchor && !node.has('<<')
}

// Read only the form's own fields. The installer applies a field delta under the
// config save gate, so unrelated keys never make a round trip through JS values.
export function inspectChannels(raw: string) {
  const doc = parseDocument(raw, { logLevel: 'silent' })
  const root = doc.contents
  const channels = directMap(root) ? root.get('channels', true) : undefined
  const writable = !doc.errors.length && (!root || directMap(root)) && (!channels || directMap(channels))
  const byId = new Map<string, unknown>()
  if (directMap(channels)) {
    for (const { key, value } of channels.items) {
      if (isScalar(key) && !key.anchor) byId.set(String(key.source ?? key.value), value)
    }
  }
  return { writable, byId }
}

export function editableInstance(row: ChannelStatus, node: unknown, callback: boolean): Instance | null {
  const { channelId: id, type } = row
  if (!row.managed || !directMap(node) || (String(node.get('type') ?? '').trim() || id) !== type
    || !adapters.includes(type as Adapter)) return null
  const adapter = type as Adapter
  const users = node.get('allowedUsers', true)
  if (users && (!isSeq(users) || users.anchor || users.items.some(item => !isScalar(item) || item.anchor || typeof item.value !== 'string'))) return null
  const existing = isSeq(users) ? users.items.map(item => String(item)) : []
  let method: Method = 'socket'
  let source = node
  if (adapter === 'wework') {
    const bot = node.get('aibot', true)
    if (bot && !directMap(bot)) return null
    const socket = directMap(bot) ? bot.get('websocket', true) : undefined
    const active = methods.filter(key => key === 'socket' ? !!socket : fields[key].some(field => node.has(field)))
    if (active.length > 1 || (active[0] === 'callback' && !callback)) return null
    method = active[0] ?? 'socket'
    if (socket) {
      // The adapter only starts an explicitly enabled socket. The form cannot
      // represent the socket's own switch independently of the channel switch.
      if (!directMap(socket) || socket.get('enabled') !== true) return null
      source = socket
    }
  }
  const values: Values = {}
  const required = fields[adapter === 'wework' ? method : adapter]
  for (const key of required) {
    const field = source.get(key, true)
    if (!field) continue
    if (!isScalar(field) || field.anchor || field.type === 'BLOCK_FOLDED' || field.type === 'BLOCK_LITERAL') return null
    if (field.value == null) continue
    // Keep the same scalar types as Main. Coercing a numeric ID here can drop
    // leading zeros and makes an incompatible value look complete on save.
    if (key === 'listenPort') {
      if (typeof field.value !== 'number' || !Number.isInteger(field.value) || field.value < 1 || field.value > 65535) return null
      values[key] = String(field.value)
    } else {
      if (typeof field.value !== 'string') return null
      if (field.value.trim()) values[key] = credentials.has(key) ? secretNameFromReference(field.value) ?? 'literal:' : field.value
    }
  }
  const missing = required.filter(key => !values[key])
  if (!row.configured && adapter !== 'weixin' && !missing.length) return null
  return {
    id, type: adapter, method, values, users: existing, mention: node.get('requireMention') !== false,
    allowAll: node.get('allowAllUsers') === true,
    otherAccess: !!(node.get('guestAgent') || node.get('mainAttachUser')),
    missing,
  }
}

export type ChannelReceipt = {
  notApplied?: string[]
  restartRequired?: string[]
  reload?: { available?: boolean; statuses?: ChannelStatus[] }
  connected?: boolean
  expired?: boolean
  userId?: string
}

export async function setupRequest<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API_BASE_PATH}/setup/${path}`, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || t('common.requestFailed', { status: response.status }))
  return data
}
